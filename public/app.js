
"use strict";

/* =========================================
   BIRTHDAY BOT — FRONTEND APPLICATION
========================================= */

const API_URL = String(
    window.BIRTHDAY_BOT_API || ""
).replace(/\/+$/, "");

const STORAGE_TOKEN = "birthday_bot_session_token";

const POLL_INTERVAL = 3000;

const MAX_POLL_ATTEMPTS = 200;


/* =========================================
   ELEMENTS
========================================= */

const phoneInput = document.getElementById("phone");

const connectButton = document.getElementById(
    "connect-button"
);

const connectionForm = document.getElementById(
    "connection-form"
);

const pairingSection = document.getElementById(
    "pairing-section"
);

const successSection = document.getElementById(
    "success-section"
);

const pairingCodeElement = document.getElementById(
    "pairing-code"
);

const copyCodeButton = document.getElementById(
    "copy-code-button"
);

const connectionStatus = document.getElementById(
    "connection-status"
);

const accountIdElement = document.getElementById(
    "account-id"
);

const formLinkElement = document.getElementById(
    "form-link"
);

const formWarning = document.getElementById(
    "form-warning"
);

const errorMessage = document.getElementById(
    "error-message"
);

const toast = document.getElementById("toast");


/* =========================================
   APPLICATION STATE
========================================= */

let sessionToken = localStorage.getItem(
    STORAGE_TOKEN
);

let pollTimer = null;

let pollAttempts = 0;

let isConnecting = false;


/* =========================================
   HELPERS
========================================= */

function showError(message) {
    errorMessage.textContent = message;

    errorMessage.classList.remove("hidden");

    errorMessage.scrollIntoView({
        behavior: "smooth",
        block: "nearest"
    });
}


function hideError() {
    errorMessage.textContent = "";

    errorMessage.classList.add("hidden");
}


function showToast(message) {
    toast.textContent = message;

    toast.classList.remove("hidden");

    window.clearTimeout(showToast.timer);

    showToast.timer = window.setTimeout(() => {
        toast.classList.add("hidden");
    }, 2500);
}


function setButtonLoading(loading) {
    connectButton.disabled = loading;

    connectButton.innerHTML = loading
        ? "Connecting... <span>⏳</span>"
        : 'Connect WhatsApp <span>→</span>';
}


function normalizePhone(value) {
    let digits = String(value || "").replace(/\D/g, "");

    if (digits.startsWith("234")) {
        // Already international format.
    } else if (
        digits.startsWith("0") &&
        digits.length === 11
    ) {
        digits = "234" + digits.slice(1);
    } else if (digits.length === 10) {
        digits = "234" + digits;
    }

    if (!/^234\d{10}$/.test(digits)) {
        throw new Error(
            "Enter a valid Nigerian WhatsApp number."
        );
    }

    return digits;
}


async function apiRequest(endpoint, data = {}) {
    if (!API_URL || API_URL.includes("REPLACE-WITH")) {
        throw new Error(
            "The website API address has not been configured yet."
        );
    }

    let response;

    try {
        response = await fetch(
            `${API_URL}${endpoint}`,
            {
                method: "POST",

                headers: {
                    "Content-Type": "application/json"
                },

                body: JSON.stringify(data)
            }
        );
    } catch {
        throw new Error(
            "Could not reach the Birthday Bot server. Please try again."
        );
    }

    let result;

    try {
        result = await response.json();
    } catch {
        throw new Error(
            "The server returned an invalid response."
        );
    }

    if (!response.ok) {
        throw new Error(
            result.error || "Something went wrong."
        );
    }

    return result;
}


/* =========================================
   CONNECTION
========================================= */

async function connectWhatsApp() {
    hideError();

    if (isConnecting) return;

    let phone;

    try {
        phone = normalizePhone(phoneInput.value);
    } catch (error) {
        showError(error.message);
        return;
    }

    isConnecting = true;

    setButtonLoading(true);

    try {
        const result = await apiRequest(
            "/api/connect",
            { phone }
        );

        if (!result.token || !result.accountCode) {
            throw new Error(
                "The server did not return a valid account session."
            );
        }

        sessionToken = result.token;

        localStorage.setItem(
            STORAGE_TOKEN,
            sessionToken
        );

        connectionForm.classList.add("hidden");

        pairingSection.classList.remove("hidden");

        pairingCodeElement.textContent =
            result.pairingCode || "CONNECTED";

        if (result.alreadyLinked) {
            connectionStatus.textContent =
                "Your WhatsApp account is already connected. Checking status...";

        } else {
            connectionStatus.textContent =
                "Enter the pairing code in WhatsApp. Waiting for connection...";
        }

        startConnectionPolling();

    } catch (error) {
        showError(error.message);

    } finally {
        isConnecting = false;

        setButtonLoading(false);
    }
}


/* =========================================
   CONNECTION STATUS
========================================= */

function startConnectionPolling() {
    stopConnectionPolling();

    pollAttempts = 0;

    checkConnectionStatus();

    pollTimer = window.setInterval(() => {
        pollAttempts++;

        if (pollAttempts >= MAX_POLL_ATTEMPTS) {
            stopConnectionPolling();

            connectionStatus.textContent =
                "Connection check timed out. Refresh the page to check again.";

            return;
        }

        checkConnectionStatus();

    }, POLL_INTERVAL);
}


function stopConnectionPolling() {
    if (pollTimer !== null) {
        window.clearInterval(pollTimer);

        pollTimer = null;
    }
}


async function checkConnectionStatus() {
    if (!sessionToken) return;

    try {
        const result = await apiRequest(
            "/api/connect-status",
            { token: sessionToken }
        );

        if (!result.connected) {
            connectionStatus.textContent =
                "Waiting for WhatsApp connection...";

            return;
        }

        stopConnectionPolling();

        showSuccess(result);

    } catch (error) {
        connectionStatus.textContent =
            error.message;
    }
}


/* =========================================
   SUCCESS SCREEN
========================================= */

function showSuccess(result) {
    pairingSection.classList.add("hidden");

    connectionForm.classList.add("hidden");

    successSection.classList.remove("hidden");

    accountIdElement.textContent =
        result.accountCode || "Unavailable";

    if (result.formUrl) {
        formLinkElement.href = result.formUrl;

        formLinkElement.classList.remove("hidden");

        formWarning.classList.add("hidden");

    } else {
        formLinkElement.classList.add("hidden");

        formWarning.classList.remove("hidden");
    }

    successSection.scrollIntoView({
        behavior: "smooth",
        block: "center"
    });
}


/* =========================================
   COPY PAIRING CODE
========================================= */

copyCodeButton.addEventListener("click", async () => {
    const code = pairingCodeElement.textContent.trim();

    if (!code || code === "CONNECTED") {
        showToast("No pairing code available.");
        return;
    }

    try {
        await navigator.clipboard.writeText(code);

        showToast("Pairing code copied!");

    } catch {
        const temporaryInput =
            document.createElement("textarea");

        temporaryInput.value = code;

        document.body.appendChild(temporaryInput);

        temporaryInput.select();

        try {
            document.execCommand("copy");

            showToast("Pairing code copied!");

        } catch {
            showToast("Unable to copy. Please copy it manually.");

        } finally {
            temporaryInput.remove();
        }
    }
});


/* =========================================
   BUTTON EVENTS
========================================= */

connectButton.addEventListener(
    "click",
    connectWhatsApp
);


phoneInput.addEventListener("keydown", event => {
    if (event.key === "Enter") {
        connectWhatsApp();
    }
});


/* =========================================
   RESTORE SESSION
========================================= */

async function restoreSession() {
    if (!sessionToken) return;

    connectionForm.classList.add("hidden");

    pairingSection.classList.remove("hidden");

    pairingCodeElement.textContent =
        "SESSION";

    connectionStatus.textContent =
        "Checking your previous WhatsApp connection...";

    try {
        const result = await apiRequest(
            "/api/connect-status",
            { token: sessionToken }
        );

        if (result.connected) {
            showSuccess(result);

        } else {
            stopConnectionPolling();

            connectionStatus.textContent =
                "Your previous WhatsApp connection is not active. Please check your WhatsApp account.";
        }

    } catch (error) {
        localStorage.removeItem(STORAGE_TOKEN);

        sessionToken = null;

        connectionForm.classList.remove("hidden");

        pairingSection.classList.add("hidden");

        showError(
            "Your previous connection session could not be restored. Please connect again."
        );
    }
}


/* =========================================
   START APPLICATION
========================================= */

document.addEventListener("DOMContentLoaded", () => {
    restoreSession();
});
