import { toFile } from "openai";

import { getAiClient } from "./chatbotAIService.js";
import readOnlyPool from "../config/chatbotReadOnlyDb.js";

// Speech-to-text and text-to-speech for the chat widget's mic / speaker buttons.
// Uses the same OpenAI key as the chat (set by a super admin, or .env fallback).

const STT_MODEL = process.env.OPENAI_STT_MODEL?.trim() || "gpt-4o-transcribe";
const TTS_MODEL = process.env.OPENAI_TTS_MODEL?.trim() || "gpt-4o-mini-tts";
const TTS_VOICE = process.env.OPENAI_TTS_VOICE?.trim() || "coral";
const ROMANIZE_MODEL = process.env.OPENAI_ROMANIZE_MODEL?.trim() || "gpt-4o-mini";

// Devanagari or Arabic (Urdu) script in a transcript.
const NON_LATIN_SCRIPT = /[ऀ-ॿ؀-ۿ]/;

const ROMANIZE_INSTRUCTIONS =
    "Transliterate the user's text into Hinglish written in Roman (English) letters, " +
    "e.g. 'आज कितने टास्क्स पेंडिंग हैं' -> 'aaj kitne tasks pending hain'. " +
    "Write English words in normal English spelling (tasks, pending, machine, overdue, on time, percentage). " +
    "Keep names and numbers as they are. Do NOT translate, answer, explain or add anything. " +
    "Output only the transliterated text.";

export const MAX_AUDIO_BYTES = 10 * 1024 * 1024;
const MAX_SPEECH_CHARS = 1500;

// Domain words + script hint so Hinglish comes back in Roman letters
// (the chat understands it best that way) and system terms are spelled right.
const STT_PROMPT =
    "Questions to the Rama Checklist and Delegation assistant about tasks, checklist, delegation, " +
    "maintenance, pending, overdue, on time, late, completed, employees, departments, admins, machines, " +
    "parts, repairs and work reports. The speaker may use Hindi, Hinglish or English. " +
    "Write Hindi and Hinglish in Roman (English) letters, for example: " +
    "'aaj kitne tasks pending hain', 'is mahine ka on time percentage batao'.";

// Real machine and department names from the database (read-only), so the mic writes
// them correctly ("Computer jp", not "Computer GP"). Cached for 10 minutes.
const NAMES_TTL_MS = 10 * 60 * 1000;
let namesCache = { text: "", at: 0 };

const buildSttPrompt = async (basePrompt = STT_PROMPT) => {
    if (Date.now() - namesCache.at > NAMES_TTL_MS) {
        try {
            const { rows } = await readOnlyPool.query(
                `SELECT STRING_AGG(name, ', ') AS names FROM (
                     SELECT DISTINCT TRIM(equipment_name) AS name FROM equipment_master
                     WHERE TRIM(COALESCE(equipment_name, '')) <> ''
                     UNION
                     SELECT DISTINCT TRIM(department) FROM users
                     WHERE TRIM(COALESCE(department, '')) <> '' AND department !~ ','
                 ) n`
            );
            namesCache = { text: String(rows[0]?.names || "").slice(0, 3000), at: Date.now() };
        } catch (error) {
            console.error("Could not load names for the speech prompt:", error.message);
            namesCache = { text: namesCache.text, at: Date.now() };
        }
    }

    return namesCache.text
        ? `${basePrompt} Machine and department names used here: ${namesCache.text}.`
        : basePrompt;
};

// Voice style per reply language. Both must sound clearly Indian, never American.
const TTS_INSTRUCTIONS = {
    hindi:
        "Voice: a native Hindi speaker from North India, like a clear Hindi news reader, working in an Indian office - " +
        "warm, confident and natural. Speak standard, clear Hindi with every word pronounced fully and distinctly " +
        "(proper Hindi sounds: त/ट, द/ड, श/स, ऋ). English work words the way educated Indians say them. " +
        "Absolutely no American or British accent. " +
        "Pace: natural conversational speed, not slow, short pauses only at sentence ends. " +
        "Read numbers in Hindi clearly.",
    english:
        "Voice: an educated Indian professional from Delhi speaking English - warm, confident and clear. " +
        "Accent: a natural, neutral INDIAN English accent, the way Indian news anchors and office professionals speak. " +
        "Absolutely NOT an American or British accent: no American 'r' sounds, no American intonation or drawl. " +
        "Pronounce every word clearly and crisply so anyone in India understands easily. " +
        "Pace: natural conversational speed, not slow. Read numbers and percentages clearly."
};

// Hindi / Hinglish replies are converted to Devanagari before speaking: TTS reads Roman
// Hinglish ("kitne tasks pending hain") with English phonetics, which sounds foreign.
const HINGLISH_HINTS = /\b(hai|hain|ka|ki|ke|ko|se|mein|me|nahi|aur|kya|kaun|aap|yeh|ye|wo|koi|sab|kuch|baje|baj|kar|liye|par|tha|thi|raha|rahe|gaya|gayi|chahiye|batayein|dekhein)\b/gi;

const DEVANAGARI_INSTRUCTIONS =
    "Rewrite the user's Hinglish (Hindi written in Roman letters, mixed with English words) in Devanagari script, " +
    "for a Hindi text-to-speech voice. Write Hindi words in correct Devanagari. Write English words in Devanagari " +
    "the way Indians pronounce them (tasks -> टास्क्स, pending -> पेंडिंग, machine -> मशीन, department -> डिपार्टमेंट, " +
    "on-time -> ऑन-टाइम, overdue -> ओवरड्यू). Write people's and place names in Devanagari, even when they are in CAPITAL letters. Numbers are given as placeholders like {{0}}, {{1}}: " +
    "copy every placeholder exactly once, unchanged and in place. Keep IDs and codes (EQ-, MIS, %) as they are. " +
    "Do NOT translate, shorten, explain or add anything. " +
    "Output only the rewritten text.";

const looksHinglish = (text) => (text.match(HINGLISH_HINTS) || []).length >= 2;

export const toDevanagari = async (client, text) => {
    if (!looksHinglish(text) || NON_LATIN_SCRIPT.test(text)) return text;

    // Numbers never go through the AI: each one is swapped for a placeholder like {{3}} and put
    // back afterwards, so an ID, amount or count can never be changed during the conversion.
    const numbers = [];
    const masked = text
        // "ABHINASH KUMAR NISHAD" -> "Abhinash Kumar Nishad": capitalised names would
        // otherwise be left in Latin letters (treated as codes) and read out letter by letter.
        .replace(/\b[A-Z]{2,}(?:\s+[A-Z]{2,})+\b/g,
            (name) => name.toLowerCase().replace(/\b[a-z]/g, (ch) => ch.toUpperCase()))
        .replace(/\d+(?:[.,]\d+)*/g, (num) => `{{${numbers.push(num) - 1}}}`);

    try {
        const response = await client.chat.completions.create({
            model: ROMANIZE_MODEL,
            temperature: 0,
            max_completion_tokens: 2500,
            messages: [
                { role: "system", content: DEVANAGARI_INSTRUCTIONS },
                { role: "user", content: masked }
            ]
        });
        const hindi = String(response.choices?.[0]?.message?.content || "").trim();
        if (!hindi || !NON_LATIN_SCRIPT.test(hindi)) return text;

        // Every placeholder must come back exactly once, otherwise use the original text.
        const found = hindi.match(/\{\{\d+\}\}/g) || [];
        const intact = found.length === numbers.length &&
            numbers.every((_, i) => found.filter((p) => p === `{{${i}}}`).length === 1);
        if (!intact) {
            console.warn("Devanagari conversion changed the numbers; speaking the original text.");
            return text;
        }

        return hindi.replace(/\{\{(\d+)\}\}/g, (_, i) => numbers[Number(i)]);
    } catch (error) {
        console.error("Devanagari conversion for speech failed:", error.message);
        return text;
    }
};

const EXTENSIONS = {
    "audio/webm": "webm",
    "audio/ogg": "ogg",
    "audio/mp4": "mp4",
    "audio/x-m4a": "m4a",
    "audio/m4a": "m4a",
    "audio/aac": "m4a",
    "audio/mpeg": "mp3",
    "audio/mp3": "mp3",
    "audio/wav": "wav",
    "audio/x-wav": "wav"
};

const createError = (message, statusCode) => {
    const error = new Error(message);
    error.statusCode = statusCode;
    return error;
};

// "audio/webm;codecs=opus" -> "audio/webm"
const baseMimeType = (contentType = "") => String(contentType).split(";")[0].trim().toLowerCase();

export const isSupportedAudioType = (contentType) => Boolean(EXTENSIONS[baseMimeType(contentType)]);


// =====================================================
// Speech -> text
// =====================================================

const transcribeRaw = async (buffer, contentType, prompt) => {
    if (!Buffer.isBuffer(buffer) || buffer.length === 0) {
        throw createError("No audio received.", 400);
    }
    if (buffer.length > MAX_AUDIO_BYTES) {
        throw createError("The recording is too long. Please keep it under a minute.", 413);
    }

    const mimeType = baseMimeType(contentType);
    const ext = EXTENSIONS[mimeType];

    if (!ext) {
        throw createError("Unsupported audio format.", 415);
    }

    const client = await getAiClient();
    const file = await toFile(buffer, `speech.${ext}`, { type: mimeType });

    const result = await client.audio.transcriptions.create({
        model: STT_MODEL,
        file,
        prompt: await buildSttPrompt(prompt)
    });

    return String(result?.text || "").trim();
};

// Chat question: Hindi comes back as Roman Hinglish (what the chat understands best).
export const transcribeAudio = async (buffer, contentType) =>
    romanize(await transcribeRaw(buffer, contentType, STT_PROMPT));

// Typing into a text box by voice: written the way the person spoke -
// Hindi in Devanagari, English in English. Never translated.
const DICTATION_PROMPT =
    "Dictation into a form of the Rama Checklist and Delegation work system (task remarks, repair requests, " +
    "task descriptions, reasons). Transcribe exactly what is said, with proper punctuation. Never translate. " +
    "If the speaker speaks Hindi, write it in Hindi Devanagari script, for example: " +
    "'मशीन का बेल्ट टूट गया है, कल तक बदल देंगे।'. If the speaker speaks English, write it in English, " +
    "for example: 'The motor bearing was replaced today.'";

const TO_DEVANAGARI_DICTATION =
    "Rewrite the user's Hindi text in Hindi Devanagari script. It may be in Urdu script or in Roman letters. " +
    "Write English words the way they are said in Hindi, in Devanagari (machine -> मशीन, belt -> बेल्ट). " +
    "Keep numbers, codes and names as spoken. Do NOT translate, answer, shorten or add anything. Output only the text.";

const URDU_SCRIPT = /[؀-ۿ]/;

export const transcribeDictation = async (buffer, contentType) => {
    const text = await transcribeRaw(buffer, contentType, DICTATION_PROMPT);

    // Hindi sometimes comes back in Urdu script or Roman letters: put it in Devanagari.
    // English stays English.
    if (!text || !(URDU_SCRIPT.test(text) || looksHinglish(text))) {
        return text;
    }

    try {
        const client = await getAiClient();
        const response = await client.chat.completions.create({
            model: ROMANIZE_MODEL,
            temperature: 0,
            max_completion_tokens: 800,
            messages: [
                { role: "system", content: TO_DEVANAGARI_DICTATION },
                { role: "user", content: text }
            ]
        });
        const hindi = String(response.choices?.[0]?.message?.content || "").trim();
        return hindi && /[ऀ-ॿ]/.test(hindi) && !URDU_SCRIPT.test(hindi) ? hindi : text;
    } catch (error) {
        console.error("Dictation Devanagari conversion failed:", error.message);
        return text;
    }
};

// The transcription models write spoken Hindi / Hinglish in Devanagari (whisper-1
// even uses Urdu script), but the team types Hinglish in Roman letters and the
// assistant replies in the script of the question. So such transcripts are
// transliterated (not translated) to Roman Hinglish. On any failure the original
// transcript is used.
const romanize = async (text) => {
    if (!text || !NON_LATIN_SCRIPT.test(text)) {
        return text;
    }

    try {
        const client = await getAiClient();
        const response = await client.chat.completions.create({
            model: ROMANIZE_MODEL,
            temperature: 0,
            max_completion_tokens: 400,
            messages: [
                { role: "system", content: ROMANIZE_INSTRUCTIONS },
                { role: "user", content: text }
            ]
        });

        const roman = String(response.choices?.[0]?.message?.content || "").trim();
        return roman && !NON_LATIN_SCRIPT.test(roman) ? roman : text;
    } catch (error) {
        console.error("Transcript transliteration failed:", error.message);
        return text;
    }
};


// =====================================================
// Text -> speech
// =====================================================

const MONTHS = ["January", "February", "March", "April", "May", "June", "July",
    "August", "September", "October", "November", "December"];

const spokenDate = (day, month, year) => {
    const d = Number(day);
    const m = Number(month);
    if (!(m >= 1 && m <= 12 && d >= 1 && d <= 31)) return null;
    return `${d} ${MONTHS[m - 1]} ${year}`;
};

// Part of the day for a 12-hour time, so "8:15 PM" -> "raat 8 baj kar 15 minute".
const dayPart = (hour, meridiem) => {
    const h24 = (hour % 12) + (meridiem === "pm" ? 12 : 0);
    if (h24 < 4) return "raat";
    if (h24 < 12) return "subah";
    if (h24 < 16) return "dopahar";
    if (h24 < 19) return "shaam";
    return "raat";
};

const spokenTime = (hour, minute, meridiem) => {
    const h = Number(hour);
    const m = Number(minute);
    const prefix = meridiem ? `${dayPart(h, meridiem.toLowerCase().replace(/\./g, ""))} ` : "";
    return m === 0 ? `${prefix}${h} baje` : `${prefix}${h} baj kar ${m} minute`;
};

// Dates and clock times as they are said aloud (otherwise TTS reads "23:45" as two bare numbers):
//   "2026-12-02 23:45" -> "2 December 2026, 23 baj kar 45 minute"
//   "02/12/2026"       -> "2 December 2026"
export const speakDatesAndTimes = (text = "") =>
    String(text)
        // ISO date / timestamp: 2026-12-02, 2026-12-02T23:45:10
        .replace(/\b(\d{4})-(\d{2})-(\d{2})(?:[T ](?=\d{1,2}:\d{2}))?/g, (all, y, mo, d) => {
            const date = spokenDate(d, mo, y);
            if (!date) return all;
            return all.length > 10 ? `${date}, ` : date;
        })
        // Indian date: 02/12/2026, 2-12-2026, 02.12.2026
        .replace(/\b(\d{1,2})[/.-](\d{1,2})[/.-](\d{4})\b/g, (all, d, mo, y) => spokenDate(d, mo, y) || all)
        // Clock time: 23:45, 23:45:10, 8:15 PM (not ratios like 3:2)
        .replace(/(^|[^\d:])([01]?\d|2[0-3]):([0-5]\d)(?::[0-5]\d)?(?:\s*([AaPp]\.?[Mm]\.?))?(?![\d:])/g,
            (all, lead, h, m, meridiem) => `${lead}${spokenTime(h, m, meridiem)}`)
        // Long numbers (IDs, phone numbers, 556627) digit by digit: "5 5 6 6 2 7". Read as one
        // big number in Hindi they are easy to mishear. Amounts (₹ / Rs) and decimals are left alone.
        .replace(/(^|[^\d.,₹])(?<!Rs\.?\s?)(\d{5,})(?![\d.,]\d)/gi,
            (all, lead, num) => `${lead}${num.split("").join(" ")}`);

// Turns a markdown chat reply into plain sentences that sound natural when read.
export const toSpeechText = (markdown = "") => {
    const lines = String(markdown)
        .replace(/```[\s\S]*?```/g, " ")
        .split(/\r?\n/);

    const spoken = [];

    for (const raw of lines) {
        let line = raw.trim();
        if (!line) continue;

        // Table separator rows: |---|:---:|
        if (/^\|?\s*:?-{2,}/.test(line) && /^[\s|:-]+$/.test(line)) continue;

        // Table rows -> "a, b, c."
        if (line.startsWith("|")) {
            line = line
                .split("|")
                .map((cell) => cell.trim())
                .filter(Boolean)
                .join(", ");
        }

        line = line
            .replace(/!\[[^\]]*\]\([^)]*\)/g, "")         // images
            .replace(/\[([^\]]+)\]\([^)]*\)/g, "$1")      // links -> text
            .replace(/^#{1,6}\s*/, "")                    // headings
            .replace(/^\s*(?:[-*+]|\d+[.)])\s+/, "")      // list bullets / numbers
            .replace(/[*_`~>]+/g, "")                     // emphasis, code, quotes
            .replace(/\s{2,}/g, " ")
            .trim();

        if (!line) continue;
        spoken.push(/[.!?।:,]$/.test(line) ? line : `${line}.`);
    }

    let text = speakDatesAndTimes(spoken.join(" "));

    if (text.length > MAX_SPEECH_CHARS) {
        const cut = text.slice(0, MAX_SPEECH_CHARS);
        const lastStop = Math.max(cut.lastIndexOf(". "), cut.lastIndexOf("। "));
        text = `${lastStop > MAX_SPEECH_CHARS / 2 ? cut.slice(0, lastStop + 1) : cut} ... Baaki jawab screen par dekhein.`;
    }

    return text;
};

// =====================================================
// Spoken reply: what a voice assistant would SAY (like ChatGPT voice), not the screen
// text read word by word. Tables, IDs and long lists stay on screen.
// =====================================================

const SPOKEN_MODEL = process.env.OPENAI_SPOKEN_MODEL?.trim() || "gpt-4o";

const SPOKEN_REPLY_RULES =
    "You are the voice of an office assistant, like ChatGPT voice mode. You get the answer that is shown on screen " +
    "(markdown, may have tables and lists). Write what you would SAY out loud, naturally, like telling a colleague.\n" +
    "Rules:\n" +
    "- Short: 2 to 4 short sentences, at most about 60 words.\n" +
    "- Main point first: totals and key counts, then what stands out (most pending, most overdue, best, worst).\n" +
    "- Never read tables row by row. Never say task IDs, serial numbers, equipment codes, long ID numbers, times or " +
    "full dates, unless the whole answer is about one single item and that detail is the point.\n" +
    "- Name at most 2 or 3 people or machines.\n" +
    "- ACCURACY IS CRITICAL: use ONLY facts from the answer. Never invent, round, merge or change a number, a status " +
    "or who did what. When you name a person, say only what the answer says about that person. If unsure, say less.\n" +
    "- Keep every person's name exactly (only change the script). Do not swap it for a similar name.\n" +
    "- Write numbers as digits.\n" +
    "- If the screen has a list or table with more rows than you mentioned, end with one short line saying the full list is on screen.\n" +
    "- If the answer is a question back to the user, just ask it briefly.\n" +
    "- No markdown, emojis, bullets or headings. Output only the words to speak.";

const SPOKEN_LANGUAGE = {
    hindi:
        "Language: spoken Hindi, written ENTIRELY in Devanagari script - not one word in Roman letters (codes like EQ-001 " +
        "may stay). Write English work words the way Indians say them, in Devanagari (टास्क, पेंडिंग, ओवरड्यू, " +
        "डिपार्टमेंट, मशीन, ऑन-टाइम, रिपेयर). Write names in Devanagari letter by letter (Abhinash Kumar Nishad -> " +
        "अभिनाश कुमार निषाद, Ajad -> आज़ाद). Example: 'आज 3 टास्क पेंडिंग हैं, जिनमें से 2 ओवरड्यू हैं। अभिषेक " +
        "कुमार के पास 2 टास्क हैं। पूरी लिस्ट स्क्रीन पर है।'",
    english:
        "Language: simple spoken Indian English. Example: 'There are 3 pending tasks today, 2 of them overdue. " +
        "Abhishek Kumar has 2 of them. The full list is on screen.'"
};

const numbersIn = (text) => String(text).match(/\d+(?:[.,]\d+)*/g) || [];
const plainNumber = (n) => n.replace(/,/g, "");
const titleCaseNames = (text) => String(text).replace(/\b[A-Z]{2,}(?:\s+[A-Z]{2,})+\b/g,
    (name) => name.toLowerCase().replace(/\b[a-z]/g, (ch) => ch.toUpperCase()));

// Returns the spoken version, or null (caller then reads the screen text) when it fails
// or mentions a number that is not in the answer.
const toSpokenReply = async (client, markdown, screenText) => {
    const language = looksHinglish(screenText) || NON_LATIN_SCRIPT.test(screenText) ? "hindi" : "english";

    try {
        const response = await client.chat.completions.create({
            model: SPOKEN_MODEL,
            temperature: 0.2,
            max_completion_tokens: 400,
            messages: [
                { role: "system", content: `${SPOKEN_REPLY_RULES}\n${SPOKEN_LANGUAGE[language]}` },
                { role: "user", content: titleCaseNames(String(markdown).slice(0, 8000)) }
            ]
        });

        const spoken = String(response.choices?.[0]?.message?.content || "").replace(/[*_#`|>"]/g, "").trim();
        if (!spoken) return null;

        // Every number spoken must exist in the answer (as written, or as said aloud,
        // e.g. the "2" and "45" of "2 December, 23 baj kar 45 minute").
        const allowed = new Set([...numbersIn(markdown), ...numbersIn(screenText)].map(plainNumber));
        const invented = numbersIn(spoken).map(plainNumber).filter((n) => !allowed.has(n));
        if (invented.length) {
            console.warn("Spoken reply had numbers not in the answer; reading the screen text instead:", invented);
            return null;
        }

        if (process.env.DEBUG_SPOKEN) console.log("SPOKEN:", spoken);
        // Times / long numbers the summary kept are said the natural way.
        return speakDatesAndTimes(spoken);
    } catch (error) {
        console.error("Spoken reply failed:", error.message);
        return null;
    }
};

export const synthesizeSpeech = async (markdown) => {
    const input = toSpeechText(markdown);

    if (!input) {
        throw createError("Nothing to read out.", 400);
    }

    const client = await getAiClient();
    const spokenInput =
        (await toSpokenReply(client, markdown, input)) ||
        (await toDevanagari(client, input));

    const response = await client.audio.speech.create({
        model: TTS_MODEL,
        voice: TTS_VOICE,
        input: spokenInput,
        response_format: "mp3",
        // Only the gpt-4o TTS models accept style instructions.
        ...(TTS_MODEL.startsWith("gpt-4o")
            ? { instructions: TTS_INSTRUCTIONS[NON_LATIN_SCRIPT.test(spokenInput) ? "hindi" : "english"] }
            : {})
    });

    return Buffer.from(await response.arrayBuffer());
};
