
"use strict";

const connectForm = document.getElementById("connectForm");
const connectSection = document.getElementById("connectSection");
const birthdaySection = document.getElementById("birthdaySection");
const pairingArea = document.getElementById("pairingArea");

const pairingCodeBox = document.getElementById("pairingCode");
const accountCodeBox = document.getElementById("accountCode");
const connectionStatus = document.getElementById("connectionStatus");

const readyAccountCode = document.getElementById("readyAccountCode");
const formLink = document.getElementById("formLink");
const formHelp = document.getElementById("formHelp");

const statusBox = document.getElementById("status");

let token = localStorage.getItem("birthday_account_token") || "";
let polling = null;

function showStatus(message, type = "") {
  statusBox.textContent = message;
  statusBox.className = type;
}

function setLoading(button, loading) {
  button.disabled = loading;
  button.textContent = loading
    ? "Preparing connection..."
    : "Get linking code";
}

async function post(endpoint, data) {
  const response = await fetch(endpoint, {
    method: "POST",
    headers: {
      "Content-Type": "application/json"
    },
    body: JSON.stringify(data)
  });

  const result = await response.json();

  if (!response.ok) {
    throw new Error(
      result.error || "Something went wrong."
    );
  }

  return result;
}

function showConnected(result) {
  clearInterval(polling);

  connectSection.classList.add("hidden");
  birthdaySection.classList.remove("hidden");

  readyAccountCode.textContent =
    `Your Account ID: ${result.accountCode}`;

  if (result.formUrl) {
    formLink.href = result.formUrl;
    formLink.classList.remove("hidden");

    formHelp.textContent =
      "This link is tied to your account. Submissions " +
      "made through it will be assigned to your WhatsApp " +
      "account automatically.";

  } else {
    formLink.classList.add("hidden");

    formHelp.textContent =
      "WhatsApp is connected, but the Google Form " +
      "Account ID field has not been configured yet. " +
      "The administrator must set " +
      "GOOGLE_FORM_ACCOUNT_ENTRY in Railway.";
  }

  showStatus(
    "Your WhatsApp account is connected.",
    "success"
  );
}

async function checkConnection() {
  if (!token) return;

  try {
    const result = await post(
      "/api/connect-status",
      { token }
    );

    if (result.connected) {
      showConnected(result);
      return;
    }

    connectionStatus.textContent =
      "Waiting for you to link your WhatsApp account...";

  } catch (error) {
    clearInterval(polling);

    localStorage.removeItem(
      "birthday_account_token"
    );

    token = "";

    showStatus(
      "Your saved browser session is invalid. " +
      "Enter your WhatsApp number again.",
      "error"
    );
  }
}

function startPolling() {
  clearInterval(polling);

  checkConnection();

  polling = setInterval(
    checkConnection,
    3000
  );
}

connectForm.addEventListener("submit", async event => {
  event.preventDefault();

  const button = document.getElementById("connectButton");
  const phone = document.getElementById("phone").value.trim();

  setLoading(button, true);
  showStatus("");

  try {
    const result = await post(
      "/api/connect",
      { phone }
    );

    token = result.token;

    localStorage.setItem(
      "birthday_account_token",
      token
    );

    pairingArea.classList.remove("hidden");

    accountCodeBox.textContent =
      `Your Account ID: ${result.accountCode}`;

    if (result.pairingCode) {
      pairingCodeBox.textContent =
        result.pairingCode;

      connectionStatus.textContent =
        "Enter this code in WhatsApp Linked Devices.";

    } else if (result.alreadyLinked) {
      pairingCodeBox.textContent = "CONNECTED";

      connectionStatus.textContent =
        "Your WhatsApp is already connected.";

    } else {
      pairingCodeBox.textContent = "WAITING";

      connectionStatus.textContent =
        "Restoring your saved WhatsApp session...";
    }

    showStatus(
      "Connection request created.",
      "success"
    );

    startPolling();

  } catch (error) {
    showStatus(error.message, "error");

  } finally {
    setLoading(button, false);
  }
});

if (token) {
  pairingArea.classList.remove("hidden");

  pairingCodeBox.textContent = "RESTORING";

  connectionStatus.textContent =
    "Checking your saved WhatsApp connection...";

  startPolling();
}
