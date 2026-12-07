import express from "express";

import {
    handleChatMessage,
    confirmWorkReport,
    exportChatData
} from "../controllers/chatbotAIController.js";

import {
    getMyTasks,
    getMyWorkHistory,
    getAdminWorkReportsController,
    getAdminDashboardSummaryController,
    getDepartmentWiseAnalyticsController,
    getEmployeeWiseTaskAnalyticsController,
    getAdminTaskAnalyticsController,
    getAdminWorkReportsByDateRangeController
} from "../controllers/chatbotController.js";

import {
    getOpenAIKeyStatus,
    setOpenAIKey,
    removeOpenAIKey
} from "../controllers/chatbotSettingsController.js";

import {
    transcribeVoice,
    dictateVoice,
    speakText
} from "../controllers/chatbotVoiceController.js";

import { MAX_AUDIO_BYTES } from "../services/chatbotVoiceService.js";

import chatbotAdminMiddleware from "../middleware/chatbotAdminMiddleware.js";
import chatbotUserMiddleware from "../middleware/chatbotUserMiddleware.js";
import superAdminMiddleware from "../middleware/superAdminMiddleware.js";

const router = express.Router();


// The audio body is raw bytes, so it is parsed here instead of by express.json().
const rawAudioParser = express.raw({
    type: ["audio/*", "application/octet-stream"],
    limit: MAX_AUDIO_BYTES
});

// JSON errors instead of Express's default HTML page (which also shows a stack trace).
const parseAudioBody = (req, res, next) =>
    rawAudioParser(req, res, (err) => {
        if (!err) return next();

        return res.status(err.status || 400).json({
            success: false,
            message: err.type === "entity.too.large"
                ? "Recording bahut lambi hai. Kripya chhota sawaal boliye (1 minute se kam)."
                : "Audio padha nahi ja saka."
        });
    });

// ==========================================
// Every active employee: speak-to-type on any text box in the app.
// Only turns speech into text (Hindi -> Devanagari, English -> English);
// it reads no task data at all.
// ==========================================

router.post("/voice/dictate", chatbotUserMiddleware, parseAudioBody, dictateVoice);


// ==========================================
// Everything below: administrators only (super_admin, div_admin, admin).
// Role is read from the database, so normal users are blocked here.
// ==========================================

router.use(chatbotAdminMiddleware);


// ==========================================
// Voice in the AI chat: mic (question -> text) and speaker (reply -> speech)
// ==========================================

router.post("/voice/transcribe", parseAudioBody, transcribeVoice);

router.post("/voice/speak", speakText);


// ==========================================
// Employee APIs
// ==========================================

router.get("/my-tasks", getMyTasks);

router.get("/my-work-history", getMyWorkHistory);


// ==========================================
// AI Chat APIs
// ==========================================

router.post("/chat", handleChatMessage);

router.post("/confirm-work-report", confirmWorkReport);

// Full data behind a chat answer, for PDF / Excel download (admin, read-only)
router.post("/admin/export", chatbotAdminMiddleware, exportChatData);


// ==========================================
// Administrator APIs
// ==========================================

// Retrieve employee work reports
router.get(
    "/admin/work-reports",
    chatbotAdminMiddleware,
    getAdminWorkReportsController
);

// Dashboard summary
router.get(
    "/admin/dashboard-summary",
    chatbotAdminMiddleware,
    getAdminDashboardSummaryController
);

// Department-wise analytics
router.get(
    "/admin/department-analytics",
    chatbotAdminMiddleware,
    getDepartmentWiseAnalyticsController
);

// Employee-wise task analytics
router.get(
    "/admin/employee-analytics",
    chatbotAdminMiddleware,
    getEmployeeWiseTaskAnalyticsController
);

// Consolidated task analytics
router.get(
    "/admin/task-analytics",
    chatbotAdminMiddleware,
    getAdminTaskAnalyticsController
);

// Date-range work reports with pagination
router.get(
    "/admin/work-reports/date-range",
    chatbotAdminMiddleware,
    getAdminWorkReportsByDateRangeController
);


// ==========================================
// Super admin only: AI settings (OpenAI key)
// The key is never returned, only its masked form.
// ==========================================

router.get("/settings/openai-key", superAdminMiddleware, getOpenAIKeyStatus);
router.put("/settings/openai-key", superAdminMiddleware, setOpenAIKey);
router.delete("/settings/openai-key", superAdminMiddleware, removeOpenAIKey);


export default router;