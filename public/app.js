
"use strict";

const connectForm = document.getElementById("connectForm");
const birthdayForm = document.getElementById("birthdayForm");
const connectSection = document.getElementById("connectSection");
const birthdaySection = document.getElementById("birthdaySection");

const pairingArea = document.getElementById("pairingArea");
const pairingCodeBox = document.getElementById("pairingCode");
const accountCodeBox = document.getElementById("accountCode");
const connectionStatus = document.getElementById("connectionStatus");
const statusBox = document.getElementById("status");

let token = localStorage.getItem("birthday_account_token") || "";
let polling = null;

function showStatus(message, type = "") {
  statusBox.textContent = message;
  statusBox.className = type;
}

function setLoading(button, loading, loadingText, normalText) {
  button.disabled = loading;
  button.textContent = loading ? loadingText : normalText;
}

async function post(endpoint, data) {
  const response = await fetch(endpoint, {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify(data)
  });

  const result = await response.json();

  if (!response.ok) {
    throw new Error(result.error || "Something went wrong.");
  }

  return result;
}

function showBirthdayForm(code) {
  clearInterval(polling);
  connectSection.classList.add("hidden");
  birthdaySection.classList.remove("hidden");
  showStatus(`WhatsApp connected. Your account code is ${code}.`, "success");
}

async function checkConnection() {
  if (!token) return;

  try {
    const result = await post("/api/connect-status", { token });

    if (result.connected) {
      showBirthdayForm(result.accountCode);
      return;
    }

    connectionStatus.textContent =
      "Waiting for you to link your WhatsApp account...";
  } catch (error) {
    clearInterval(polling);
    localStorage.removeItem("birthday_account_token");
    token = "";
    showStatus("Your connection session expired. Please connect again.", "error");
  }
}

function startPolling() {
  clearInterval(polling);
  checkConnection();
  polling = setInterval(checkConnection, 3000);
}

connectForm.addEventListener("submit", async event => {
  event.preventDefault();

  const button = document.getElementById("connectButton");
  const phone = document.getElementById("phone").value.trim();

  setLoading(button, true, "Preparing connection...", "Get linking code");
  showStatus("");

  try {
    const result = await post("/api/connect", { phone });

    token = result.token;
    localStorage.setItem("birthday_account_token", token);

    pairingArea.classList.remove("hidden");
    accountCodeBox.textContent = `Your account code: ${result.accountCode}`;

    if (result.pairingCode) {
      pairingCodeBox.textContent = result.pairingCode;
      connectionStatus.textContent =
        "Enter this code in WhatsApp Linked Devices.";
    } else if (result.alreadyLinked) {
      pairingCodeBox.textContent = "CONNECTED";
      connectionStatus.textContent = "Your WhatsApp is already connected.";
    } else {
      pairingCodeBox.textContent = "WAITING";
      connectionStatus.textContent =
        "Your saved WhatsApp session is reconnecting.";
    }

    showStatus("Connection request created.", "success");
    startPolling();
  } catch (error) {
    showStatus(error.message, "error");
  } finally {
    setLoading(button, false, "Preparing connection...", "Get linking code");
  }
});

birthdayForm.addEventListener("submit", async event => {
  event.preventDefault();

  if (!token) {
    showStatus("Connect your WhatsApp account first.", "error");
    return;
  }

  const button = document.getElementById("submitButton");

  const data = {
    token,
    name: document.getElementById("name").value.trim(),
    birthday: document.getElementById("birthday").value,
    message: document.getElementById("message").value.trim()
  };

  setLoading(button, true, "Submitting...", "Submit appreciation");
  showStatus("");

  try {
    const result = await post("/api/submit", data);

    birthdayForm.reset();
    showStatus(
      `${result.message} Your account code is ${result.accountCode}.`,
      "success"
    );
  } catch (error) {
    showStatus(error.message, "error");
  } finally {
    setLoading(button, false, "Submitting...", "Submit appreciation");
  }
});

// Restore a connection when a visitor reloads the page.
if (token) {
  connectSection.classList.remove("hidden");
  pairingArea.classList.remove("hidden");
  pairingCodeBox.textContent = "RESTORING";
  connectionStatus.textContent = "Checking your saved WhatsApp connection...";
  startPolling();
}
