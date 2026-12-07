import {
    isSupportedAudioType,
    synthesizeSpeech,
    transcribeAudio,
    transcribeDictation
} from "../services/chatbotVoiceService.js";

const sendError = (res, error, fallback) => {
    if (error?.code === "NO_OPENAI_KEY") {
        return res.status(503).json({ success: false, message: "The AI key is not configured." });
    }

    const statusCode = error?.statusCode || 500;

    if (statusCode === 500) {
        console.error(`${fallback}:`, error?.message || error);
    }

    return res.status(statusCode).json({
        success: false,
        message: statusCode === 500 ? fallback : error.message
    });
};


// POST /voice/transcribe  (raw audio body, Content-Type: audio/webm | audio/mp4 | ...)
export const transcribeVoice = async (req, res) => {
    try {
        if (!isSupportedAudioType(req.headers["content-type"])) {
            return res.status(415).json({ success: false, message: "Unsupported audio format." });
        }

        const text = await transcribeAudio(req.body, req.headers["content-type"]);

        if (!text) {
            return res.status(422).json({
                success: false,
                message: "Awaaz samajh nahi aayi. Kripya dobara boliye."
            });
        }

        return res.status(200).json({ success: true, data: { text } });
    } catch (error) {
        return sendError(res, error, "Unable to convert speech to text.");
    }
};


// POST /voice/dictate  (raw audio body) - mic on any text box: Hindi in Devanagari, English in English
export const dictateVoice = async (req, res) => {
    try {
        if (!isSupportedAudioType(req.headers["content-type"])) {
            return res.status(415).json({ success: false, message: "Unsupported audio format." });
        }

        const text = await transcribeDictation(req.body, req.headers["content-type"]);

        if (!text) {
            return res.status(422).json({
                success: false,
                message: "आवाज़ समझ नहीं आई, कृपया दोबारा बोलिए। (Could not understand, please speak again.)"
            });
        }

        return res.status(200).json({ success: true, data: { text } });
    } catch (error) {
        return sendError(res, error, "Unable to convert speech to text.");
    }
};


// POST /voice/speak  { text }  ->  audio/mpeg
export const speakText = async (req, res) => {
    try {
        const { text } = req.body || {};

        if (typeof text !== "string" || !text.trim() || text.length > 20000) {
            return res.status(400).json({ success: false, message: "Valid text is required." });
        }

        const audio = await synthesizeSpeech(text);

        res.setHeader("Content-Type", "audio/mpeg");
        res.setHeader("Content-Length", audio.length);
        res.setHeader("Cache-Control", "no-store");
        return res.status(200).send(audio);
    } catch (error) {
        return sendError(res, error, "Unable to generate speech.");
    }
};
