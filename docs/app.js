
"use strict";

const API_BASE = String(
    window.BIRTHDAY_BOT_API || ""
).replace(/\/+$/, "");

// Saved locally so the page can resume on reload, but the server
// never depends on it: Account ID + WhatsApp number is enough to
// retrieve the account from any browser.
const ACCOUNT_KEY = "birthday_bot_account";

const POLL_INTERVAL = 3000;
const MAX_POLLS = 200;

let polling = false;
let pollGeneration = 0;
let currentPairingCode = "";

const elements = {};

function getElements() {
    const ids = [
        "connection-form",
        "phone-number",
        "connect-button",
        "connection-section",
        "connection-error",
        "pairing-section",
        "pairing-code",
        "copy-code-button",
        "new-code-button",
        "restart-registration-button",
        "connection-status",
        "pairing-error",
        "success-section",
        "account-code",
        "form-link",
        "form-warning",
        "toast"
    ];

    for (const id of ids) {
        elements[id] = document.getElementById(id);
    }
}

function show(element) {
    if (element) element.classList.remove("hidden");
}

function hide(element) {
    if (element) element.classList.add("hidden");
}

function setMessage(element, message) {
    if (!element) return;

    element.textContent = message;
    show(element);
}

function showToast(message) {
    const toast = elements.toast;

    if (!toast) return;

    toast.textContent = message;
    show(toast);

    window.setTimeout(() => {
        hide(toast);
    }, 2500);
}

function setButtonLoading(button, loading, text) {
    if (!button) return;

    button.disabled = loading;

    if (loading) {
        button.dataset.originalText = button.textContent;
        button.textContent = text || "Please wait...";
    } else if (button.dataset.originalText) {
        button.textContent = button.dataset.originalText;
        delete button.dataset.originalText;
    }
}

function normalizePhone(value) {
    let digits = String(value || "").replace(/\D/g, "");

    if (digits.startsWith("234") && digits.length === 13) {
        return digits;
    }

    if (digits.startsWith("0") && digits.length === 11) {
        return "234" + digits.slice(1);
    }

    if (digits.length === 10) {
        return "234" + digits;
    }

    throw new Error(
        "Enter a valid Nigerian WhatsApp number."
    );
}

function saveAccount(account) {
    try {
        localStorage.setItem(
            ACCOUNT_KEY,
            JSON.stringify({
                accountCode: account.accountCode || "",
                phone: account.phone || ""
            })
        );
    } catch {
        // Storage may be unavailable; the account is still usable
        // in this session and can be recovered with the same number.
    }
}

function loadAccount() {
    try {
        const raw = localStorage.getItem(ACCOUNT_KEY);

        if (!raw) return null;

        const account = JSON.parse(raw);

        if (
            account &&
            /^BB-[A-F0-9]{8}$/.test(
                String(account.accountCode || "")
            ) &&
            /^\d{6,15}$/.test(String(account.phone || ""))
        ) {
            return account;
        }
    } catch {
        // Fall through.
    }

    return null;
}

function clearAccount() {
    try {
        localStorage.removeItem(ACCOUNT_KEY);
    } catch {
        // Ignore storage errors.
    }
}

async function apiRequest(endpoint, payload = {}) {
    if (!API_BASE || API_BASE.includes("REPLACE-WITH")) {
        throw new Error(
            "The Birthday Bot API address has not been configured."
        );
    }

    let response;

    try {
        response = await fetch(
            `${API_BASE}${endpoint}`,
            {
                method: "POST",
                headers: {
                    "Content-Type": "application/json"
                },
                body: JSON.stringify(payload)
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

    if (!response.ok || !result.ok) {
        throw new Error(
            result.error || "Something went wrong."
        );
    }

    return result;
}

function showPairing(pairingCode) {
    currentPairingCode = String(pairingCode || "");

    if (elements["pairing-code"]) {
        elements["pairing-code"].textContent =
            currentPairingCode || "Waiting...";
    }

    show(elements["pairing-section"]);
    hide(elements["connection-section"]);
    hide(elements["success-section"]);

    if (elements["connection-status"]) {
        elements["connection-status"].textContent =
            currentPairingCode
                ? "Enter this code in WhatsApp to link your account. If no notification appears on your phone, open WhatsApp > Settings > Linked Devices > Link a Device > \"Link with phone number\" and type it there."
                : "Waiting for WhatsApp to finish connecting...";
    }
}

function showSuccess(data) {
    hide(elements["connection-section"]);
    hide(elements["pairing-section"]);
    show(elements["success-section"]);

    if (elements["account-code"]) {
        elements["account-code"].textContent =
            data.accountCode || "Unavailable";
    }

    const link = data.formUrl || "";

    if (link && elements["form-link"]) {
        elements["form-link"].href = link;
        show(elements["form-link"]);
        hide(elements["form-warning"]);
    } else {
        if (elements["form-link"]) {
            elements["form-link"].removeAttribute("href");
            elements["form-link"].classList.add("hidden");
        }

        show(elements["form-warning"]);
    }
}

// Status is always checked with Account ID + WhatsApp number, so it
// works from any browser where those two values are known.
async function checkConnectionStatus(account) {
    return apiRequest(
        "/api/connect-status",
        {
            accountCode: account.accountCode,
            phone: account.phone
        }
    );
}

async function pollConnection() {
    if (polling) return;

    polling = true;
    const generation = ++pollGeneration;

    const account = loadAccount();

    if (!account) {
        polling = false;
        return;
    }

    try {
        for (let attempt = 0; attempt < MAX_POLLS; attempt++) {
            await new Promise(resolve => {
                window.setTimeout(resolve, POLL_INTERVAL);
            });

            if (generation !== pollGeneration) return;

            let status;

            try {
                status = await checkConnectionStatus(account);
            } catch (error) {
                if (
                    error.message.includes(
                        "Account not found"
                    )
                ) {
                    clearAccount();
                    throw error;
                }

                if (elements["connection-status"]) {
                    elements["connection-status"].textContent =
                        "Still waiting for the server. Retrying...";
                }

                continue;
            }

            if (generation !== pollGeneration) return;

            if (status && status.connected) {
                showSuccess(status);
                showToast("WhatsApp connected successfully!");
                return;
            }
        }

        if (
            generation === pollGeneration &&
            elements["connection-status"]
        ) {
            elements["connection-status"].textContent =
                "Connection is taking longer than expected. " +
                "Keep this page open and check WhatsApp.";
        }
    } catch (error) {
        if (generation === pollGeneration) {
            setMessage(elements["pairing-error"], error.message);
        }
    } finally {
        if (generation === pollGeneration) {
            polling = false;
        }
    }
}

async function handleConnectionSubmit(event) {
    event.preventDefault();

    hide(elements["connection-error"]);
    hide(elements["pairing-error"]);

    const button = elements["connect-button"];

    try {
        if (!elements["phone-number"]) {
            throw new Error("Phone number input is unavailable.");
        }

        const phone = normalizePhone(
            elements["phone-number"].value
        );

        setButtonLoading(
            button,
            true,
            "Preparing WhatsApp connection..."
        );

        // The backend creates the account on first use or returns
        // the existing one for the same number. It owns the
        // Account ID; the browser only stores a reminder copy.
        const result = await apiRequest(
            "/api/connect",
            { phone }
        );

        saveAccount({
            accountCode: result.accountCode,
            phone
        });

        if (result.alreadyLinked) {
            const status = await checkConnectionStatus({
                accountCode: result.accountCode,
                phone
            });

            if (status && status.connected) {
                showSuccess(status);
                return;
            }
        }

        showPairing(result.pairingCode);
        pollConnection();

    } catch (error) {
        setMessage(
            elements["connection-error"],
            error.message
        );
    } finally {
        setButtonLoading(button, false);
    }
}

async function generateNewPairingCode() {
    const button = elements["new-code-button"];

    hide(elements["pairing-error"]);

    const account = loadAccount();

    if (!account) {
        setMessage(
            elements["pairing-error"],
            "Your saved account is missing. Please enter your WhatsApp number again."
        );
        return;
    }

    try {
        setButtonLoading(
            button,
            true,
            "Generating new code..."
        );

        const result = await apiRequest(
            "/api/new-pairing-code",
            {
                accountCode: account.accountCode,
                phone: account.phone
            }
        );

        if (result.connected) {
            showSuccess(result);
            showToast("WhatsApp is already connected.");
            return;
        }

        showPairing(result.pairingCode);
        showToast("A fresh pairing code is ready.");

        pollConnection();

    } catch (error) {
        setMessage(
            elements["pairing-error"],
            error.message
        );
    } finally {
        setButtonLoading(button, false);
    }
}

function restartRegistration() {
    const confirmed = window.confirm(
        "Start a new registration? If you enter the same WhatsApp number later, your existing Account ID and birthday records will be restored."
    );

    if (!confirmed) return;

    // Stop the previous polling loop.
    pollGeneration++;
    polling = false;
    currentPairingCode = "";

    // Clear only this browser's reminder copy. The server keeps the
    // account: entering the same number brings it back, even in
    // another browser.
    clearAccount();

    hide(elements["pairing-section"]);
    hide(elements["success-section"]);
    hide(elements["pairing-error"]);
    hide(elements["connection-error"]);

    show(elements["connection-section"]);

    if (elements["pairing-code"]) {
        elements["pairing-code"].textContent = "--------";
    }

    if (elements["phone-number"]) {
        elements["phone-number"].value = "";
        elements["phone-number"].focus();
    }

    showToast("Enter your WhatsApp number to register again.");
}

async function copyPairingCode() {
    if (!currentPairingCode) {
        showToast("No pairing code is available yet.");
        return;
    }

    try {
        await navigator.clipboard.writeText(
            currentPairingCode
        );

        showToast("Pairing code copied!");
    } catch {
        const temporary = document.createElement("textarea");

        temporary.value = currentPairingCode;
        temporary.style.position = "fixed";
        temporary.style.opacity = "0";

        document.body.appendChild(temporary);
        temporary.select();

        const copied = document.execCommand("copy");

        temporary.remove();

        showToast(
            copied
                ? "Pairing code copied!"
                : "Unable to copy. Please copy it manually."
        );
    }
}

async function restoreSession() {
    const account = loadAccount();

    // No saved account in this browser: show the connection form.
    // The user can retrieve their existing account at any time by
    // entering the same WhatsApp number.
    if (!account) {
        show(elements["connection-section"]);

        if (elements["phone-number"]) {
            elements["phone-number"].focus();
        }

        return;
    }

    hide(elements["connection-error"]);

    try {
        const status = await checkConnectionStatus(account);

        if (status.connected) {
            showSuccess(status);
            return;
        }

        hide(elements["connection-section"]);
        show(elements["pairing-section"]);

        if (elements["pairing-code"]) {
            elements["pairing-code"].textContent =
                "Reconnect pending";
        }

        if (elements["connection-status"]) {
            elements["connection-status"].textContent =
                "Your account is saved. WhatsApp is currently " +
                "reconnecting. You can request a fresh pairing code below.";
        }

        show(elements["new-code-button"]);
        pollConnection();

    } catch (error) {
        console.error("Account restoration failed:", error);

        if (
            error.message.includes("Account not found")
        ) {
            clearAccount();

            show(elements["connection-section"]);

            setMessage(
                elements["connection-error"],
                "No account matches the saved details. Enter your WhatsApp number to continue."
            );

            return;
        }

        // Keep the saved account if the server is temporarily
        // unavailable; the user can still request a fresh code.
        hide(elements["connection-section"]);
        show(elements["pairing-section"]);

        if (elements["pairing-code"]) {
            elements["pairing-code"].textContent =
                "Code unavailable";
        }

        if (elements["connection-status"]) {
            elements["connection-status"].textContent =
                "Could not reach the server. Your saved account has not been erased. " +
                "Try again or generate a fresh pairing code.";
        }

        show(elements["new-code-button"]);

        setMessage(
            elements["pairing-error"],
            error.message
        );
    }
}

function initialize() {
    getElements();

    if (elements["connection-form"]) {
        elements["connection-form"].addEventListener(
            "submit",
            handleConnectionSubmit
        );
    }

    if (elements["copy-code-button"]) {
        elements["copy-code-button"].addEventListener(
            "click",
            copyPairingCode
        );
    }

    if (elements["new-code-button"]) {
        elements["new-code-button"].addEventListener(
            "click",
            generateNewPairingCode
        );
    }

    if (elements["restart-registration-button"]) {
        elements["restart-registration-button"].addEventListener(
            "click",
            restartRegistration
        );
    }

    restoreSession();
}

document.addEventListener("DOMContentLoaded", initialize);
