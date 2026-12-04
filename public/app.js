
"use strict";

const phoneSection = document.getElementById("phoneSection");
const codeSection = document.getElementById("codeSection");
const formSection = document.getElementById("formSection");

const phoneForm = document.getElementById("phoneForm");
const codeForm = document.getElementById("codeForm");
const birthdayForm = document.getElementById("birthdayForm");

const statusBox = document.getElementById("status");

let phone = "";
let verificationToken = "";

function showStatus(message, type = "") {
  statusBox.textContent = message;
  statusBox.className = type;
}

function showSection(section) {
  [phoneSection, codeSection, formSection].forEach(item => {
    item.classList.add("hidden");
  });

  section.classList.remove("hidden");
}

function setLoading(button, loading, loadingText, normalText) {
  button.disabled = loading;
  button.textContent = loading ? loadingText : normalText;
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
    throw new Error(result.error || "Something went wrong.");
  }

  return result;
}

// Step 1: Request an OTP.
phoneForm.addEventListener("submit", async event => {
  event.preventDefault();

  const button = document.getElementById("sendCode");

  phone = document.getElementById("phone").value.trim();

  setLoading(button, true, "Sending code...", "Send verification code");
  showStatus("");

  try {
    const result = await post("/api/request-code", { phone });

    showSection(codeSection);
    showStatus(result.message, "success");

    document.getElementById("code").focus();
  } catch (error) {
    showStatus(error.message, "error");
  } finally {
    setLoading(button, false, "Sending code...", "Send verification code");
  }
});

// Step 2: Verify the OTP.
codeForm.addEventListener("submit", async event => {
  event.preventDefault();

  const button = document.getElementById("verifyCode");
  const code = document.getElementById("code").value.trim();

  setLoading(button, true, "Verifying...", "Verify number");
  showStatus("");

  try {
    const result = await post("/api/verify-code", {
      phone,
      code
    });

    verificationToken = result.token;

    showSection(formSection);
    showStatus("Number verified. Complete the form.", "success");
  } catch (error) {
    showStatus(error.message, "error");
  } finally {
    setLoading(button, false, "Verifying...", "Verify number");
  }
});

// Allow a visitor to return to the number screen.
document.getElementById("changeNumber").addEventListener("click", () => {
  phone = "";
  verificationToken = "";
  document.getElementById("code").value = "";

  showSection(phoneSection);
  showStatus("");
});

// Step 3: Submit the form.
birthdayForm.addEventListener("submit", async event => {
  event.preventDefault();

  if (!verificationToken) {
    showStatus("Please verify your WhatsApp number again.", "error");
    showSection(phoneSection);
    return;
  }

  const button = document.getElementById("submitForm");

  const data = {
    token: verificationToken,
    name: document.getElementById("name").value.trim(),
    birthday: document.getElementById("birthday").value,
    message: document.getElementById("message").value.trim()
  };

  setLoading(button, true, "Submitting...", "Submit appreciation");
  showStatus("");

  try {
    const result = await post("/api/submit", data);

    verificationToken = "";
    birthdayForm.reset();

    birthdayForm.classList.add("hidden");
    formSection.querySelector("h2").textContent = "Thank you!";
    formSection.querySelector(".muted").textContent = result.message;

    showStatus("Your response has been submitted.", "success");
  } catch (error) {
    showStatus(error.message, "error");
  } finally {
    setLoading(button, false, "Submitting...", "Submit appreciation");
  }
});
