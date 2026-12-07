import pool from "../config/chatbotDb.js";

const ADMIN_ROLES = ["admin", "div_admin", "super_admin"];

// Requests per minute for normal employees, to keep OpenAI usage under control
// now that every employee can use speak-to-type.
const USER_LIMIT_PER_MINUTE = Number(process.env.CHATBOT_USER_LIMIT_PER_MINUTE) || 20;
const WINDOW_MS = 60 * 1000;
const recentRequests = new Map(); // username -> timestamps (ms)

const isRateLimited = (username) => {
    const now = Date.now();
    const key = username.toLowerCase();
    const times = (recentRequests.get(key) || []).filter((t) => now - t < WINDOW_MS);

    if (times.length >= USER_LIMIT_PER_MINUTE) {
        recentRequests.set(key, times);
        return true;
    }

    times.push(now);
    recentRequests.set(key, times);
    return false;
};

// Old entries are dropped now and then so the map cannot grow without limit.
setInterval(() => {
    const now = Date.now();
    for (const [key, times] of recentRequests) {
        if (!times.some((t) => now - t < WINDOW_MS)) recentRequests.delete(key);
    }
}, 5 * WINDOW_MS).unref();

// Any ACTIVE employee (all roles). Used only for speak-to-type (/voice/dictate),
// which turns speech into text and reads no task data.
const chatbotUserMiddleware = async (req, res, next) => {
    try {
        const username = req.user?.username;

        if (!username) {
            return res.status(401).json({
                success: false,
                message: "Authentication required."
            });
        }

        const { rows } = await pool.query(
            `SELECT user_name, role, status
             FROM users
             WHERE LOWER(TRIM(user_name)) = LOWER(TRIM($1))
             LIMIT 1`,
            [username]
        );

        if (rows.length === 0 || rows[0].status !== "active") {
            return res.status(403).json({
                success: false,
                message: "Active employee account not found."
            });
        }

        const role = String(rows[0].role || "").toLowerCase();

        if (!ADMIN_ROLES.includes(role) && isRateLimited(rows[0].user_name)) {
            return res.status(429).json({
                success: false,
                message: "Bahut zyada requests. Kripya 1 minute baad dobara koshish karein."
            });
        }

        req.chatUser = { username: rows[0].user_name, role };
        next();

    } catch (error) {
        console.error("Chatbot User Authorization Error:", error);

        return res.status(500).json({
            success: false,
            message: "Unable to verify your account."
        });
    }
};

export default chatbotUserMiddleware;
