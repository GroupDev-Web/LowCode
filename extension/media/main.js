(function () {
  const vscode = acquireVsCodeApi();

  const loginView = document.getElementById("login-view");
  const chatView = document.getElementById("chat-view");
  const loginForm = document.getElementById("login-form");
  const signupForm = document.getElementById("signup-form");
  const githubLoginButton = document.getElementById("github-login");
  const authMessage = document.getElementById("auth-message");
  const accountLabel = document.getElementById("account-label");
  const modeToggle = document.getElementById("mode-toggle");
  const newSessionButton = document.getElementById("new-session");
  const logoutButton = document.getElementById("logout-button");
  const historyButton = document.getElementById("history-button");
  const historyPanel = document.getElementById("history-panel");
  const historyList = document.getElementById("history-list");
  const historyClose = document.getElementById("history-close");
  const messages = document.getElementById("messages");
  const emptyState = document.getElementById("empty-state");
  const composer = document.getElementById("composer");
  const composerInput = document.getElementById("composer-input");
  const sendButton = document.getElementById("send-button");
  const busyIndicator = document.getElementById("busy-indicator");
  const busyLabel = document.getElementById("busy-label");

  let permissionMode = "ask";

  function setBusy(busy, label) {
    busyIndicator.classList.toggle("hidden", !busy);
    busyLabel.textContent = label || "Working…";
    sendButton.disabled = busy;
  }

  function updateEmptyState() {
    emptyState.classList.toggle("hidden", messages.children.length > 1);
  }

  function addBubble(role, text) {
    const bubble = document.createElement("div");
    bubble.className = `message ${role}`;
    const avatar = document.createElement("div");
    avatar.className = "avatar";
    avatar.textContent = role === "user" ? "🧑" : "⌁";
    const body = document.createElement("div");
    body.className = "message-body";
    const speaker = document.createElement("div");
    speaker.className = "speaker";
    speaker.textContent = role === "user" ? "You" : "LowCode";
    const bubbleText = document.createElement("div");
    bubbleText.className = "bubble";
    bubbleText.textContent = text;
    body.append(speaker, bubbleText);
    bubble.append(avatar, body);
    messages.append(bubble);
    messages.scrollTop = messages.scrollHeight;
    updateEmptyState();
  }

  function addQuestionCard(id, question, options, allowFreeText) {
    const card = document.createElement("div");
    card.className = "card question-card";
    const label = document.createElement("div");
    label.className = "card-title";
    label.textContent = question;
    card.append(label);

    function answer(value) {
      if (!value) return;
      card.remove();
      vscode.postMessage({ type: "answer", id, value });
    }

    if (options.length) {
      const optionsRow = document.createElement("div");
      optionsRow.className = "card-options";
      for (const option of options) {
        const button = document.createElement("button");
        button.className = "option-button";
        button.textContent = option;
        button.addEventListener("click", () => answer(option));
        optionsRow.append(button);
      }
      card.append(optionsRow);
    }

    if (allowFreeText || !options.length) {
      if (options.length) {
        const hint = document.createElement("div");
        hint.className = "muted card-freetext-hint";
        hint.textContent = "Or type your own answer:";
        card.append(hint);
      }
      const row = document.createElement("div");
      row.className = "card-freetext";
      const input = document.createElement("input");
      input.type = "text";
      input.placeholder = "Type your answer…";
      const submit = document.createElement("button");
      submit.textContent = "Send";
      submit.addEventListener("click", () => answer(input.value.trim()));
      input.addEventListener("keydown", (event) => {
        if (event.key === "Enter") answer(input.value.trim());
      });
      row.append(input, submit);
      card.append(row);
    }

    messages.append(card);
    messages.scrollTop = messages.scrollHeight;
    updateEmptyState();
  }

  function addApprovalCard(id, kind, title, detail) {
    const card = document.createElement("div");
    card.className = "card approval-card";
    const label = document.createElement("div");
    label.className = "card-title";
    label.textContent = `${kind === "write_file" ? "📝" : "⚙️"} ${title}`;
    const pre = document.createElement("pre");
    pre.className = "card-detail";
    pre.textContent = detail;

    const row = document.createElement("div");
    row.className = "card-options";
    const approve = document.createElement("button");
    approve.textContent = "Approve";
    approve.className = "option-button primary";
    const reject = document.createElement("button");
    reject.textContent = "Reject";
    reject.className = "option-button";
    const always = document.createElement("button");
    always.textContent = "Always allow";
    always.className = "option-button";

    function respond(approved, always_) {
      card.remove();
      vscode.postMessage({ type: "approve", id, approved, always: always_ });
    }

    approve.addEventListener("click", () => respond(true, false));
    reject.addEventListener("click", () => respond(false, false));
    always.addEventListener("click", () => respond(true, true));

    row.append(approve, reject, always);
    card.append(label, pre, row);
    messages.append(card);
    messages.scrollTop = messages.scrollHeight;
    updateEmptyState();
  }

  function updateModeToggle() {
    modeToggle.textContent = permissionMode === "auto" ? "Auto-approve: ON" : "Asks before actions";
    modeToggle.classList.toggle("active", permissionMode === "auto");
  }

  function renderHistoryList(chats) {
    historyList.innerHTML = "";
    if (!chats.length) {
      const empty = document.createElement("div");
      empty.className = "muted history-empty";
      empty.textContent = "No saved conversations yet.";
      historyList.append(empty);
      return;
    }
    for (const chat of chats) {
      const row = document.createElement("button");
      row.type = "button";
      row.className = "history-row";
      const title = document.createElement("span");
      title.className = "history-title";
      title.textContent = chat.title || "New chat";
      const date = document.createElement("span");
      date.className = "muted history-date";
      date.textContent = new Date(chat.updated_at).toLocaleString();
      row.append(title, date);
      row.addEventListener("click", () => {
        vscode.postMessage({ type: "openChat", id: chat.id });
        historyPanel.classList.add("hidden");
      });
      historyList.append(row);
    }
  }

  const pendingUndoButtons = new Map();

  function addFileEditCard(id, path) {
    const card = document.createElement("div");
    card.id = `edit-${id}`;
    card.className = "card file-edit-card";
    const label = document.createElement("div");
    label.className = "card-title";
    label.textContent = `📝 Edited ${path}`;
    const undoButton = document.createElement("button");
    undoButton.className = "option-button";
    undoButton.textContent = "Undo";
    undoButton.addEventListener("click", () => {
      undoButton.disabled = true;
      undoButton.textContent = "Undoing…";
      pendingUndoButtons.set(path, undoButton);
      vscode.postMessage({ type: "undoEdit", path });
    });
    card.append(label, undoButton);
    messages.append(card);
    messages.scrollTop = messages.scrollHeight;
    updateEmptyState();
  }

  window.addEventListener("message", (event) => {
    const message = event.data;
    switch (message.type) {
      case "state":
        loginView.classList.toggle("hidden", message.loggedIn);
        chatView.classList.toggle("hidden", !message.loggedIn);
        accountLabel.textContent = message.username ? `Signed in as ${message.username}` : "";
        permissionMode = message.permissionMode;
        updateModeToggle();
        return;
      case "authError":
        authMessage.textContent = message.message;
        return;
      case "authNotice":
        authMessage.textContent = message.message;
        return;
      case "chatMessage":
        addBubble(message.role, message.text);
        return;
      case "question":
        addQuestionCard(message.id, message.question, message.options, message.allowFreeText);
        return;
      case "approval":
        addApprovalCard(message.id, message.kind, message.title, message.detail);
        return;
      case "busy":
        setBusy(message.busy, message.label);
        return;
      case "clear":
        messages.innerHTML = "";
        messages.append(emptyState);
        updateEmptyState();
        historyPanel.classList.add("hidden");
        messages.classList.remove("hidden");
        return;
      case "chatList":
        renderHistoryList(message.chats);
        return;
      case "fileEdited":
        addFileEditCard(message.id, message.path);
        return;
      case "undoResult": {
        const button = pendingUndoButtons.get(message.path);
        if (button) {
          button.textContent = message.ok ? "Undone" : "Undo failed";
          pendingUndoButtons.delete(message.path);
        }
        addBubble("assistant", message.message);
        return;
      }
    }
  });

  loginForm.addEventListener("submit", (event) => {
    event.preventDefault();
    authMessage.textContent = "";
    vscode.postMessage({
      type: "login",
      email: document.getElementById("login-email").value.trim(),
      password: document.getElementById("login-password").value,
    });
  });

  signupForm.addEventListener("submit", (event) => {
    event.preventDefault();
    authMessage.textContent = "";
    vscode.postMessage({
      type: "signup",
      email: document.getElementById("signup-email").value.trim(),
      username: document.getElementById("signup-username").value.trim(),
      password: document.getElementById("signup-password").value,
    });
  });

  githubLoginButton.addEventListener("click", () => {
    authMessage.textContent = "";
    vscode.postMessage({ type: "loginGithub" });
  });

  historyButton.addEventListener("click", () => {
    messages.classList.add("hidden");
    historyPanel.classList.remove("hidden");
    historyList.innerHTML = "";
    const loading = document.createElement("div");
    loading.className = "muted history-empty";
    loading.textContent = "Loading…";
    historyList.append(loading);
    vscode.postMessage({ type: "listChats" });
  });

  historyClose.addEventListener("click", () => {
    historyPanel.classList.add("hidden");
    messages.classList.remove("hidden");
  });

  composer.addEventListener("submit", (event) => {
    event.preventDefault();
    const text = composerInput.value.trim();
    if (!text) return;
    composerInput.value = "";
    vscode.postMessage({ type: "send", text });
  });

  composerInput.addEventListener("keydown", (event) => {
    if (event.key === "Enter" && !event.shiftKey) {
      event.preventDefault();
      composer.requestSubmit();
    }
  });

  modeToggle.addEventListener("click", () => vscode.postMessage({ type: "togglePermissionMode" }));
  newSessionButton.addEventListener("click", () => vscode.postMessage({ type: "newSession" }));
  logoutButton.addEventListener("click", () => vscode.postMessage({ type: "logout" }));

  vscode.postMessage({ type: "ready" });
})();
