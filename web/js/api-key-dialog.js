/**
 * API Key Dialog Module
 * 
 * 负责 Model 认证配置管理。支持 API Key 模式和 OAuth 模式切换。
 */
import { state } from "./config.js";
import { saveConfigData, restartRuntime } from "./api.js";
import { refreshWebSocketConnectionPreference } from "./chat.js";

// --- DOM Elements ---
let dialog;
let openBtn;
let closeBtn;
let saveBtn;
let restartBtn;
let providerSelect;
let apiKeyInput;
let baseUrlInput;
let baseUrlGroup;
let modelIdInput;
let modelIdGroup;
let protocolSelect;
let protocolGroup;
let apikeySection;
let oauthSection;
let oauthLoginBtn;
let oauthLogoutBtn;
let oauthStatusIndicator;
let oauthStatusText;
let statusEl;
let oauthPending;
let oauthAuthLink;
let oauthManual;
let oauthCode;
let oauthPoll;

// --- Public API ---

export function initApiKeyDialog() {
  dialog = document.getElementById("apikey-dialog");
  openBtn = document.getElementById("open-apikey-btn");
  closeBtn = document.getElementById("close-apikey-btn");
  saveBtn = document.getElementById("save-apikey-btn");
  restartBtn = document.getElementById("restart-apikey-btn");
  providerSelect = document.getElementById("apikey-provider-select");
  apiKeyInput = document.getElementById("apikey-input");
  baseUrlInput = document.getElementById("apikey-baseurl-input");
  baseUrlGroup = document.getElementById("apikey-baseurl-group");
  modelIdInput = document.getElementById("apikey-modelid-input");
  modelIdGroup = document.getElementById("apikey-modelid-group");
  protocolSelect = document.getElementById("apikey-protocol-select");
  protocolGroup = document.getElementById("apikey-protocol-group");
  apikeySection = document.getElementById("apikey-apikey-section");
  oauthSection = document.getElementById("apikey-oauth-section");
  oauthLoginBtn = document.getElementById("oauth-login-btn");
  oauthLogoutBtn = document.getElementById("oauth-logout-btn");
  oauthStatusIndicator = document.getElementById("oauth-status-indicator");
  oauthStatusText = document.getElementById("oauth-status-text");
  statusEl = document.getElementById("apikey-status");
  oauthPending = document.getElementById("oauth-pending");
  oauthAuthLink = document.getElementById("oauth-auth-link");
  oauthManual = document.getElementById("oauth-manual");
  oauthCode = document.getElementById("oauth-code");

  if (!dialog) return;

  if (openBtn) {
    openBtn.addEventListener("click", open);
  }
  if (closeBtn) {
    closeBtn.addEventListener("click", close);
  }
  if (saveBtn) {
    saveBtn.addEventListener("click", handleSave);
  }
  if (restartBtn) {
    restartBtn.addEventListener("click", handleRestart);
  }
  if (providerSelect) {
    providerSelect.addEventListener("change", updateProviderUI);
  }
  if (oauthLoginBtn) {
    oauthLoginBtn.addEventListener("click", handleOAuthLogin);
  }
  if (oauthLogoutBtn) {
    oauthLogoutBtn.addEventListener("click", handleOAuthLogout);
  }
  document.getElementById("oauth-cancel-btn").addEventListener("click", () => {
    void sendOAuthAction("cancel", { provider: providerSelect.value }).catch(showOAuthError);
  });
  document.getElementById("oauth-submit-code").addEventListener("click", async () => {
    try {
      await sendOAuthAction("code", { provider: providerSelect.value, code: oauthCode.value });
      oauthCode.value = "";
    } catch (error) {
      showOAuthError(error);
    }
  });
  if (baseUrlInput) {
    baseUrlInput.addEventListener("input", updateModelIdVisibility);
  }
}

/**
 * 根据当前连接状态更新按钮外观
 */
export function updateApiKeyButton() {
  if (!openBtn) return;
  const config = state.config;
  const currentProvider = config?.provider || "openai";
  const meta = config?.supportedProviders?.[currentProvider];
  
  const connected = meta?.authType === "oauth" 
    ? config?.oauthConnected 
    : config?.hasApiKey;

  if (connected) {
    openBtn.classList.add("connected");
    openBtn.querySelector(".action-btn-label").textContent = "Model Configured";
  } else {
    openBtn.classList.remove("connected");
    openBtn.querySelector(".action-btn-label").textContent = "Provide Model Auth";
  }
}

// --- Internal Helpers ---

function open() {
  populateForm();
  dialog.showModal();
}

function close() {
  dialog.close();
  setStatus("", "");
}

function populateForm() {
  const config = state.config;
  if (!config) return;

  // Provider
  if (config.provider && providerSelect) {
    providerSelect.value = config.provider;
  }
  updateProviderUI();

  setStatus("", "");

  // API Key & BaseURL
  if (config.hasApiKey && config.apiKey) {
    apiKeyInput.value = config.apiKey;
  } else if (config.hasApiKey) {
    apiKeyInput.value = "***************************************************";
  } else {
    apiKeyInput.value = "";
  }
  if (baseUrlInput) {
    baseUrlInput.value = config.baseUrl || "";
  }
  if (modelIdInput) {
    modelIdInput.value = config.modelId || "";
  }
  if (protocolSelect) {
    protocolSelect.value = config.apiProtocol || "openai-completions";
  }

  // OAuth Status
  if (config.oauthConnected) {
    updateOAuthUI(true);
  } else {
    updateOAuthUI(false);
  }
}

function updateProviderUI() {
  if (!providerSelect) return;
  const p = providerSelect.value;
  const meta = state.config?.supportedProviders?.[p];
  
  if (!meta) return;

  if (meta.authType === "oauth") {
    // Show OAuth section, hide API Key section
    if (apikeySection) apikeySection.style.display = "none";
    if (oauthSection) oauthSection.style.display = "";
    if (saveBtn) saveBtn.style.display = "none";
    checkOAuthStatus();
  } else {
    // Show API Key section, hide OAuth section
    if (apikeySection) apikeySection.style.display = "";
    if (oauthSection) oauthSection.style.display = "none";
    if (saveBtn) saveBtn.style.display = "";
    
    // Toggle BaseURL input
    if (baseUrlGroup) {
      baseUrlGroup.style.display = meta.supportsBaseUrl ? "" : "none";
    }

    if (baseUrlInput) {
      baseUrlInput.placeholder =
        meta.baseUrlPlaceholder || "https://api.openai.com/v1";
    }

    // Show model name field only when a custom base URL is filled in
    updateModelIdVisibility();
    
    // Update placeholder
    if (apiKeyInput) {
      apiKeyInput.placeholder = meta.placeholder || "sk-...";
    }
  }
}

function updateModelIdVisibility() {
  if (!modelIdGroup) return;
  const hasCustomUrl = baseUrlInput && baseUrlInput.value.trim().length > 0;
  modelIdGroup.style.display = hasCustomUrl ? "" : "none";
  if (protocolGroup) {
    protocolGroup.style.display = hasCustomUrl ? "" : "none";
  }
}

async function handleSave() {
  const key = apiKeyInput.value.trim();
  const provider = providerSelect.value;
  const baseUrl = baseUrlInput.value.trim();
  const modelId = modelIdInput ? modelIdInput.value.trim() : "";
  const apiProtocol = protocolSelect ? protocolSelect.value : "";

  // If OAuth is selected, we don't handle it here but it shouldn't happen as save button is hidden
  const meta = state.config?.supportedProviders?.[provider];
  if (meta?.authType === "oauth") return;

  const updates = { provider };
  if (baseUrl !== state.config.baseUrl) {
    updates.baseUrl = baseUrl;
  }
  if (modelId !== (state.config.modelId || "")) {
    updates.modelId = modelId;
  }
  const hasCustomUrl = baseUrl.length > 0;
  if (hasCustomUrl && apiProtocol !== (state.config.apiProtocol || "openai-completions")) {
    updates.apiProtocol = apiProtocol;
  } else if (!hasCustomUrl && state.config.apiProtocol) {
    updates.apiProtocol = "";
  }
  
  if (key && key !== "***************************************************" && key !== state.config.apiKey) {
    updates.key = key;
  }

  try {
    saveBtn.disabled = true;
    const res = await saveConfigData(updates);

    state.config.provider = res.provider;
    state.config.baseUrl = res.baseUrl || "";
    state.config.modelId = res.modelId || "";
    state.config.apiProtocol = res.apiProtocol || "";
    if (updates.key) {
      state.config.hasApiKey = true;
      state.config.apiKey = updates.key;
    }
    
    populateForm();
    state.restartRequired = !!res.requiresRestart;
    updateApiKeyButton();
    refreshWebSocketConnectionPreference();

    if (res.requiresRestart) {
      setStatus("Settings saved. Restart service to apply changes.", "warning");
      updateRestartButton(true);
    } else {
      setStatus("Settings saved successfully", "success");
      setTimeout(() => close(), 1200);
    }
  } catch (err) {
    setStatus("Save failed: " + err.message, "error");
  } finally {
    saveBtn.disabled = false;
  }
}

async function handleOAuthLogin() {
  const provider = providerSelect.value;
  oauthLoginBtn.disabled = true;
  const authorizationTab = window.open("about:blank", "_blank");
  if (authorizationTab) authorizationTab.opener = null;
  setStatus("Starting OAuth login...", "warning");

  try {
    if (provider !== state.config.provider) {
      await saveConfigData({ provider, baseUrl: "", modelId: "", apiProtocol: "" });
      Object.assign(state.config, { provider, baseUrl: "", modelId: "", apiProtocol: "" });
    }
    const data = await sendOAuthAction("login", { provider });
    if (data.error) throw new Error(data.error);
    if (data.authUrl && authorizationTab) authorizationTab.location = data.authUrl;
    else authorizationTab?.close();
    updateOAuthLogin(data);
  } catch (err) {
    authorizationTab?.close();
    showOAuthError(err);
    oauthLoginBtn.disabled = false;
  }
}

async function sendOAuthAction(action, body) {
  const res = await fetch(`/api/oauth/${action}`, {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify(body),
  });
  const data = await res.json();
  if (!res.ok) throw new Error(data.error || "OAuth request failed.");
  return data;
}

function showOAuthError(error) {
  setStatus(error.message, "error");
}

async function handleOAuthLogout() {
  const provider = providerSelect.value;
  try {
    await sendOAuthAction("logout", { provider });
    updateOAuthUI(false);
    state.config.oauthConnected = false;
    updateApiKeyButton();
    refreshWebSocketConnectionPreference();
    setStatus("Logged out successfully", "success");
  } catch (err) {
    setStatus("Logout failed: " + err.message, "error");
  }
}

async function checkOAuthStatus() {
  const provider = providerSelect.value;
  try {
    const res = await fetch(`/api/oauth/status?provider=${encodeURIComponent(provider)}`);
    if (!res.ok) throw new Error("Could not check OAuth login status.");
    const status = await res.json();
    if (providerSelect.value === provider) updateOAuthLogin(status);
  } catch (err) {
    showOAuthError(err);
    oauthLoginBtn.disabled = false;
  }
}

function updateOAuthLogin(status) {
  clearTimeout(oauthPoll);
  const pending = status.status === "pending";
  const wasPending = !oauthPending.hidden;
  oauthPending.hidden = !pending;
  oauthAuthLink.hidden = !status.authUrl;
  oauthManual.hidden = !status.canSubmitCode;
  if (status.authUrl) oauthAuthLink.href = status.authUrl;
  if (pending) {
    oauthLoginBtn.disabled = true;
    setStatus("Waiting for authorization in your browser.", "warning");
    oauthPoll = setTimeout(checkOAuthStatus, 2000);
    return;
  }
  oauthCode.value = "";
  updateOAuthUI(!!status.connected);
  if (status.provider === state.config.provider) {
    state.config.oauthConnected = !!status.connected;
    updateApiKeyButton();
    refreshWebSocketConnectionPreference();
  }
  if (status.error) setStatus(status.error, "error");
  if (status.connected && wasPending) {
    state.restartRequired = true;
    setStatus("Connected. Restart service to apply changes.", "success");
    updateRestartButton(true);
  }
}

function updateOAuthUI(connected) {
  if (connected) {
    if (oauthStatusIndicator) {
      oauthStatusIndicator.classList.remove("oauth-disconnected");
      oauthStatusIndicator.classList.add("oauth-connected");
    }
    if (oauthStatusText) oauthStatusText.textContent = "Connected";
    if (oauthLoginBtn) oauthLoginBtn.style.display = "none";
    if (oauthLogoutBtn) oauthLogoutBtn.style.display = "";
  } else {
    if (oauthStatusIndicator) {
      oauthStatusIndicator.classList.add("oauth-disconnected");
      oauthStatusIndicator.classList.remove("oauth-connected");
    }
    if (oauthStatusText) oauthStatusText.textContent = "Not Connected";
    if (oauthLoginBtn) {
      oauthLoginBtn.style.display = "";
      oauthLoginBtn.disabled = false;
    }
    if (oauthLogoutBtn) oauthLogoutBtn.style.display = "none";
  }
}

async function handleRestart() {
  if (!restartBtn) return;

  restartBtn.disabled = true;
  if (saveBtn) saveBtn.disabled = true;
  setStatus("Restarting service...", "warning");

  try {
    await restartRuntime();
    setTimeout(() => {
      window.location.reload();
    }, 6000);
  } catch (err) {
    if (saveBtn) saveBtn.disabled = false;
    restartBtn.disabled = false;
    setStatus("Restart failed: " + err.message, "error");
  }
}

function updateRestartButton(show) {
  if (!restartBtn) return;
  restartBtn.hidden = !show;
  restartBtn.disabled = false;
}

function setStatus(message, status) {
  if (!statusEl) return;
  statusEl.textContent = message;
  statusEl.className = status ? `status-text ${status}` : "status-text";
}
