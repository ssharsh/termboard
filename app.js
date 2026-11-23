const STORAGE_KEY = "termboard.v1";
const DEFAULT_DEADLINES = [
  { id: "d-1", title: "Reflection paper: attention", type: "assignment", date: "2026-11-23", source: "Syllabus, p. 4 · 500-word reflection on this week’s reading." },
  { id: "d-2", title: "Reading: Selective Attention", type: "reading", date: "2026-11-25", source: "Syllabus, p. 3 · Chapter 8, pages 201–228." },
  { id: "d-3", title: "Lab report 4: visual search", type: "assignment", date: "2026-11-30", source: "Syllabus, p. 6 · Submit the lab report before class." },
  { id: "d-4", title: "Midterm 2", type: "exam", date: "2026-12-02", source: "Syllabus, p. 2 · In-class exam covering units 4–6." },
  { id: "d-5", title: "Reading: Memory Systems", type: "reading", date: "2026-12-04", source: "Syllabus, p. 4 · Chapter 10 and the short article." },
  { id: "d-6", title: "Research proposal", type: "assignment", date: "2026-12-07", source: "Syllabus, p. 7 · Proposal and annotated bibliography." },
  { id: "d-7", title: "Final exam", type: "exam", date: "2026-12-11", source: "Syllabus, p. 2 · Cumulative final, 9:00–11:00 a.m." }
];
const DEFAULT_COURSE = {
  code: "PSYC 210",
  title: "Intro to Cognitive Science",
  term: "Fall quarter",
  year: null,
  startDate: "",
  endDate: "",
  timezone: Intl.DateTimeFormat().resolvedOptions().timeZone || "UTC"
};

const $ = (selector) => document.querySelector(selector);
const $$ = (selector) => [...document.querySelectorAll(selector)];

function loadState() {
  try {
    const saved = JSON.parse(localStorage.getItem(STORAGE_KEY));
    if (saved && Array.isArray(saved.deadlines)) return { ...saved, course: saved.course || { ...DEFAULT_COURSE }, syllabus: saved.syllabus || null, extraction: null };
  } catch (error) {
    console.warn("Could not read saved Termboard data.", error);
  }
  return { deadlines: DEFAULT_DEADLINES, course: { ...DEFAULT_COURSE }, syllabus: null, extraction: null };
}

let state = loadState();
let activeFilter = "all";
let selectedWeek = null;
let toastTimer;
let syncAfterSave = false;
let calendarStatus = { configured: false, connected: false };
let authUser = null;
let billingStatus = {
  ready: false,
  configured: false,
  demoMode: true,
  premium: false,
  requiresLogin: true,
  canManage: false,
  priceLabel: null,
  reason: "Billing setup has not been completed yet."
};
let authMode = "login";
let authResetToken = "";
let authVerificationEmail = "";
let authFeedback = null;
let cloudSaveTimer;

const dateFormatter = new Intl.DateTimeFormat("en-US", { month: "short", day: "numeric" });
const weekdayFormatter = new Intl.DateTimeFormat("en-US", { weekday: "short" });
const monthFormatter = new Intl.DateTimeFormat("en-US", { month: "short" });
const currentDateFormatter = new Intl.DateTimeFormat("en-US", { weekday: "long", month: "long", day: "numeric" });

function saveState() {
  try {
    const { extraction, ...persistedState } = state;
    localStorage.setItem(STORAGE_KEY, JSON.stringify(persistedState));
  } catch (error) {
    showToast("This browser could not save your changes locally.");
  }
  if (authUser && billingStatus.premium) {
    clearTimeout(cloudSaveTimer);
    cloudSaveTimer = setTimeout(() => persistWorkspace(), 350);
  }
}

function workspacePayload() {
  return { deadlines: state.deadlines, course: state.course, syllabus: state.syllabus };
}

function saveLocalState() {
  try {
    localStorage.setItem(STORAGE_KEY, JSON.stringify({ ...state, extraction: null }));
  } catch {
    showToast("This browser could not save your changes locally.");
  }
}

async function persistWorkspace() {
  if (!authUser || !billingStatus.premium) return;
  try {
    const response = await fetch("/api/workspace", {
      method: "PUT",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify(workspacePayload())
    });
    if (!response.ok) {
      const result = await response.json().catch(() => ({}));
      showToast(result.error || "Could not save changes to your account.");
    }
  } catch {
    showToast("Could not reach the account storage service.");
  }
}

function localDate(isoDate) {
  const [year, month, day] = isoDate.split("-").map(Number);
  return new Date(year, month - 1, day, 12);
}

function isoDate(date) {
  const year = date.getFullYear();
  const month = String(date.getMonth() + 1).padStart(2, "0");
  const day = String(date.getDate()).padStart(2, "0");
  return `${year}-${month}-${day}`;
}

function startOfWeek(date) {
  const result = new Date(date.getFullYear(), date.getMonth(), date.getDate(), 12);
  const mondayOffset = (result.getDay() + 6) % 7;
  result.setDate(result.getDate() - mondayOffset);
  return result;
}

function formatWeek(date) {
  return `${monthFormatter.format(date)} ${date.getDate()}`;
}

function deadlinesSorted() {
  return [...state.deadlines].sort((a, b) => a.date.localeCompare(b.date));
}

function typeLabel(type) {
  return { exam: "Exam", assignment: "Assignment", reading: "Reading" }[type] || "Deadline";
}

function deadlineMarkup(deadline) {
  const date = localDate(deadline.date);
  const safeTitle = escapeHtml(deadline.title);
  const safeSource = escapeHtml(deadline.source || "Add a note from the syllabus.");
  return `<article class="deadline-row" tabindex="0" role="button" aria-label="Edit ${safeTitle}, due ${dateFormatter.format(date)}" data-edit-id="${escapeHtml(deadline.id)}">
    <span class="date-tile"><span class="date-month">${monthFormatter.format(date)}</span><span class="date-day">${date.getDate()}</span></span>
    <span class="deadline-copy"><span class="deadline-title">${safeTitle}</span><span class="deadline-source">${safeSource}${deadline.googleEventId ? " · In Google Calendar" : ""}</span></span>
    <span class="type-pill type-${deadline.type}">${typeLabel(deadline.type)}</span>
    <span class="row-chevron" aria-hidden="true">›</span>
  </article>`;
}

function escapeHtml(value) {
  return String(value).replace(/[&<>"']/g, (char) => ({ "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;", "'": "&#39;" })[char]);
}

function renderDeadlines() {
  const sorted = deadlinesSorted();
  const now = new Date();
  now.setHours(0, 0, 0, 0);
  let visible = sorted.filter((deadline) => localDate(deadline.date) >= now);
  const upcomingCount = visible.length;
  const firstUpcoming = visible[0];
  $("#current-date-label").textContent = currentDateFormatter.format(new Date()).toUpperCase();
  if (firstUpcoming) {
    const daysUntil = Math.round((localDate(firstUpcoming.date) - now) / 86400000);
    $("#next-deadline-copy").textContent = daysUntil === 0 ? "First one is today" : daysUntil === 1 ? "First one tomorrow" : `First one in ${daysUntil} days`;
  } else {
    $("#next-deadline-copy").textContent = "Nothing due yet";
  }
  if (activeFilter !== "all") visible = visible.filter((deadline) => deadline.type === activeFilter);
  if (selectedWeek) visible = visible.filter((deadline) => isoDate(startOfWeek(localDate(deadline.date))) === selectedWeek);

  const limit = selectedWeek || activeFilter !== "all" ? visible.length : 5;
  const shown = visible.slice(0, limit);
  $("#deadline-list").innerHTML = shown.map(deadlineMarkup).join("");
  $("#empty-state").hidden = shown.length > 0;
  $("#all-tab-count").textContent = upcomingCount;
  $("#up-next-count").textContent = upcomingCount;
  $("#nav-count").textContent = upcomingCount;
  $("#add-another-button").hidden = selectedWeek !== null;
  bindDeadlineRows();
}

function buildWeeks() {
  const currentMonday = startOfWeek(new Date());
  const weeks = Array.from({ length: 5 }, (_, index) => {
    const monday = new Date(currentMonday);
    monday.setDate(monday.getDate() + index * 7);
    const key = isoDate(monday);
    const items = state.deadlines.filter((item) => isoDate(startOfWeek(localDate(item.date))) === key);
    const weight = items.reduce((sum, item) => sum + ({ exam: 3, assignment: 2, reading: 1 }[item.type] || 1), 0);
    return { monday, key, items, weight };
  });

  const max = Math.max(1, ...weeks.map((week) => week.weight));
  const heatmap = $("#heatmap");
  heatmap.innerHTML = weeks.map((week, index) => {
    const level = week.weight === 0 ? 0 : Math.min(3, Math.ceil((week.weight / max) * 3));
    const selected = selectedWeek === week.key ? " selected" : "";
    const count = week.items.length;
    return `<button class="heat-week${selected}" type="button" data-week="${week.key}" aria-label="Week of ${formatWeek(week.monday)}: ${count} deadlines" aria-pressed="${selectedWeek === week.key}">
      <span class="heat-week-label">${index === 0 ? "This week" : formatWeek(week.monday)}</span>
      <span class="heat-block level-${level}">${count || "·"}</span>
    </button>`;
  }).join("");

  const busiest = [...weeks].sort((a, b) => b.weight - a.weight || a.monday - b.monday)[0];
  if (busiest && busiest.weight > 0) {
    $("#busiest-week").textContent = formatWeek(busiest.monday);
    $("#busiest-count").textContent = `${busiest.items.length} deadline${busiest.items.length === 1 ? "" : "s"}`;
    $("#workload-note").innerHTML = `<span class="note-icon" aria-hidden="true">↗</span><p><strong>Week of ${formatWeek(busiest.monday)} looks busy.</strong> You have ${busiest.items.length} deadline${busiest.items.length === 1 ? "" : "s"} landing close together.</p>`;
  } else {
    $("#busiest-week").textContent = "—";
    $("#busiest-count").textContent = "no deadlines";
    $("#workload-note").innerHTML = `<span class="note-icon" aria-hidden="true">✓</span><p><strong>A little breathing room.</strong> No upcoming deadlines in this five-week view.</p>`;
  }
  $("#this-week-count").textContent = weeks[0].items.length;

  heatmap.querySelectorAll("[data-week]").forEach((button) => {
    button.addEventListener("click", () => {
      const nextWeek = selectedWeek === button.dataset.week ? null : button.dataset.week;
      selectedWeek = nextWeek;
      render();
      if (selectedWeek) $("#deadlines").scrollIntoView({ behavior: "smooth", block: "start" });
    });
  });
}

function bindDeadlineRows() {
  $$("[data-edit-id]").forEach((row) => {
    const open = () => openDeadlineModal(row.dataset.editId);
    row.addEventListener("click", open);
    row.addEventListener("keydown", (event) => {
      if (event.key === "Enter" || event.key === " ") {
        event.preventDefault();
        open();
      }
    });
  });
}

function renderSyllabus() {
  const syllabus = state.syllabus;
  if (!syllabus) {
    $("#syllabus-name").textContent = "PSYC210_syllabus.pdf";
    $("#syllabus-status").textContent = "Sample syllabus · 12 pages";
    $("#syllabus-file-card").classList.remove("uploaded-file");
    return;
  }
  $("#syllabus-name").textContent = syllabus.name;
  $("#syllabus-status").textContent = syllabus.pageCount
    ? `Scanned ${syllabus.pageCount} pages · ${formatBytes(syllabus.size)} · PDF not stored`
    : `Selected · ${formatBytes(syllabus.size)} · waiting for scan`;
  $("#syllabus-file-card").classList.add("uploaded-file");
}

function renderExtraction() {
  const panel = $("#extraction-panel");
  const extraction = state.extraction;
  if (!extraction) {
    panel.hidden = true;
    return;
  }
  panel.hidden = false;
  const candidates = extraction.candidates || [];
  const pages = extraction.pages || [];
  $("#extraction-title").textContent = extraction.filename ? `Review ${extraction.filename}` : "Syllabus scan";
  $("#extraction-summary").textContent = extraction.pageCount
    ? `${extraction.pageCount} pages scanned · ${extraction.ocrPages || 0} OCR page${extraction.ocrPages === 1 ? "" : "s"} · ${candidates.length} candidate deadline${candidates.length === 1 ? "" : "s"} · ${extraction.method === "ai" ? "AI assisted" : "text matching"}`
    : "Reading the PDF locally…";
  $("#extraction-warning").textContent = extraction.warning || "Check the source page and date before adding a deadline.";
  $("#candidate-list").innerHTML = candidates.length ? candidates.map((candidate) => {
    const dueText = candidate.date
      ? `Date found: ${dateFormatter.format(localDate(candidate.date))}`
      : candidate.rawDate ? `Date wording: “${candidate.rawDate}” · needs confirmation` : "Date needs confirmation";
    return `<article class="candidate-card">
      <div class="candidate-topline"><strong class="candidate-title">${escapeHtml(candidate.title)}</strong><span class="candidate-meta">p. ${candidate.sourcePage} · ${typeLabel(candidate.type)}</span></div>
      <p class="candidate-excerpt">“${escapeHtml(candidate.sourceExcerpt)}”</p>
      <div class="candidate-actions"><span class="candidate-date">${escapeHtml(dueText)}</span><button class="candidate-add" type="button" data-add-candidate="${escapeHtml(candidate.id)}">Review &amp; add</button></div>
    </article>`;
  }).join("") : `<p class="no-candidates">No likely deadlines were found automatically. Use the extracted page text below to add one manually.</p>`;
  $("#page-text-details").hidden = pages.length === 0;
  $("#page-text-summary").textContent = `View extracted page text (${pages.length} page${pages.length === 1 ? "" : "s"})`;
  $("#page-text-list").innerHTML = pages.map((page) => `<section class="page-text-item"><strong>Page ${page.page}${page.ocr ? " · OCR" : ""}</strong><pre>${escapeHtml(page.text || "No readable text on this page.")}</pre></section>`).join("");
}

function render() {
  renderDeadlines();
  buildWeeks();
  renderSyllabus();
  renderExtraction();
  renderCourse();
  renderAccount();
  renderPremiumPlan();
  $$(".tab").forEach((tab) => {
    const selected = tab.dataset.filter === activeFilter;
    tab.classList.toggle("active", selected);
    tab.setAttribute("aria-selected", String(selected));
  });
}

function initializePwa() {
  const installButton = $("#install-app-button");
  let deferredInstallPrompt = null;
  const isStandalone = window.matchMedia("(display-mode: standalone)").matches || navigator.standalone === true;
  installButton.hidden = isStandalone;

  if ("serviceWorker" in navigator) {
    navigator.serviceWorker.register("/service-worker.js").catch((error) => {
      console.warn("Termboard offline support could not be started.", error);
    });
  }

  window.addEventListener("beforeinstallprompt", (event) => {
    event.preventDefault();
    deferredInstallPrompt = event;
    installButton.hidden = false;
  });
  window.addEventListener("appinstalled", () => {
    deferredInstallPrompt = null;
    installButton.hidden = true;
    showToast("Termboard was added to your device.");
  });
  installButton.addEventListener("click", async () => {
    if (deferredInstallPrompt) {
      const prompt = deferredInstallPrompt;
      deferredInstallPrompt = null;
      await prompt.prompt();
      const choice = await prompt.userChoice;
      if (choice.outcome === "accepted") installButton.hidden = true;
      return;
    }
    const isAppleMobile = /iphone|ipad|ipod/i.test(navigator.userAgent)
      || (navigator.platform === "MacIntel" && navigator.maxTouchPoints > 1);
    showToast(isAppleMobile
      ? "In Safari, tap Share → Add to Home Screen, then turn on Open as Web App."
      : "Open your browser menu and choose Install Termboard or Add to Home Screen.");
  });
}

function renderCourse() {
  const course = state.course || DEFAULT_COURSE;
  $("#term-label").textContent = course.term || "Set term";
  $("#term-year-label").textContent = course.year || (course.startDate ? "Dates set" : "Set dates");
  $("#course-code-label").textContent = course.code || "Course";
  $("#course-title-label").textContent = course.title || "Course details";
  $("#welcome-course-label").textContent = `${course.code || "Course"}.`;
  $("#deadline-modal .modal-eyebrow").textContent = course.code || "COURSE";
}

function renderAccount() {
  const signedIn = Boolean(authUser);
  const accountControls = signedIn && authMode !== "reset";
  const isLogin = authMode === "login";
  const isRegister = authMode === "register";
  const isForgot = authMode === "forgot";
  const isReset = authMode === "reset";
  const isVerify = authMode === "verify";
  $("#auth-open-button").textContent = signedIn ? authUser.email : "Sign in";
  $("#auth-open-button").title = signedIn ? "Account and sign out" : "Sign in or create an account";
  $("#auth-modal-title").textContent = isReset ? "Choose a new password" : signedIn ? "Your account" : isRegister ? "Create your account" : isForgot ? "Reset your password" : isVerify ? "Verify your email" : "Sign in to Termboard";
  $("#auth-modal-copy").textContent = isReset ? "Choose a new password for your account." : signedIn ? billingStatus.premium ? `Signed in as ${authUser.email}. Your workspace is backed up to this account.` : `Signed in as ${authUser.email}. Upgrade to Premium to sync your workspace across devices.` : isVerify ? "Verify your email address to continue." : isForgot ? "We’ll send a password reset link if an account exists for that address." : "Create an account, then upgrade to Premium for workspace backup and calendar sync.";
  $("#auth-email-field").hidden = signedIn || isReset;
  $("#auth-password-field").hidden = accountControls || isForgot || isVerify;
  $("#auth-email").required = !signedIn && !isReset;
  $("#auth-password").required = (!signedIn || isReset) && !isForgot && !isVerify;
  $("#auth-password-label").textContent = isReset ? "New password" : "Password";
  $("#auth-password").autocomplete = isReset || isRegister ? "new-password" : "current-password";
  $("#auth-password").placeholder = isForgot ? "" : "At least 10 characters";
  $("#auth-submit").hidden = accountControls || isVerify;
  $("#auth-mode-toggle").hidden = accountControls || !(isLogin || isRegister);
  $("#auth-mode-toggle").textContent = isRegister ? "I already have an account" : "Create an account";
  $("#auth-forgot-button").hidden = accountControls || !isLogin;
  $("#auth-back-button").hidden = accountControls || !(isForgot || isReset);
  $("#auth-back-button").textContent = "Back to sign in";
  $("#auth-signout-button").hidden = !signedIn || isReset;
  $("#auth-submit").textContent = isRegister ? "Create account" : isForgot ? "Send reset link" : isReset ? "Update password" : "Sign in";
  $("#auth-verification-panel").hidden = accountControls || !isVerify;
  $("#auth-verification-copy").textContent = authVerificationEmail ? `If ${authVerificationEmail} can be registered, a verification link has been sent. It expires in 24 hours.` : "Check your inbox for a verification link. It expires in 24 hours.";
  $("#auth-error").textContent = authFeedback?.kind === "error" ? authFeedback.text : "";
  $("#auth-error").hidden = authFeedback?.kind !== "error";
  $("#auth-message").textContent = authFeedback?.kind === "success" ? authFeedback.text : "";
  $("#auth-message").hidden = authFeedback?.kind !== "success";
}

function renderPremiumPlan() {
  const premium = Boolean(billingStatus.premium);
  const needsBillingManagement = billingStatus.canManage && ["incomplete", "past_due", "unpaid", "paused"].includes(billingStatus.subscriptionStatus);
  const button = $("#premium-checkout-button");
  $("#account-plan-label").textContent = premium ? "Premium plan" : "Free plan";
  $("#premium-open-button").textContent = "Premium";
  $("#premium-open-button").title = premium ? "View your Premium plan" : "Explore Termboard Premium";
  $("#premium-price").textContent = billingStatus.priceLabel || "$4.99 / month";
  $("#premium-price-note").textContent = billingStatus.priceLabel
    ? "Recurring price from Stripe. Manage or cancel any time."
    : "Suggested starting price; your Stripe price sets the actual charge.";

  if (premium) {
    const aiRemaining = Math.max(0, Number(billingStatus.aiExtractionsLimit || 5) - Number(billingStatus.aiExtractionsUsed || 0));
    $("#premium-status").textContent = `Premium is active. ${aiRemaining} AI-assisted extraction${aiRemaining === 1 ? "" : "s"} left this month.`;
    button.textContent = billingStatus.canManage ? "Manage subscription" : "Premium active";
    button.disabled = !billingStatus.canManage || !billingStatus.ready;
  } else if (needsBillingManagement) {
    $("#premium-status").textContent = "Your subscription needs attention. Update the payment method or subscription in Stripe.";
    button.textContent = "Manage billing";
    button.disabled = !billingStatus.ready;
  } else if (billingStatus.ready) {
    $("#premium-status").textContent = authUser
      ? "Upgrade securely through Stripe Checkout."
      : "Sign in or create an account before subscribing.";
    button.textContent = authUser ? "Start Premium" : "Sign in to upgrade";
    button.disabled = false;
  } else {
    $("#premium-status").textContent = billingStatus.reason || "Checkout is not configured yet.";
    button.textContent = "Billing setup needed";
    button.disabled = true;
  }
}

function openPremiumModal() {
  renderPremiumPlan();
  $("#premium-modal").hidden = false;
}

function closePremiumModal() {
  $("#premium-modal").hidden = true;
}

async function refreshBillingStatus() {
  try {
    const response = await fetch("/api/billing/status", { cache: "no-store" });
    if (!response.ok) throw new Error("Could not load billing status.");
    billingStatus = await response.json();
  } catch {
    // The free browser-only planner remains available when billing isn't configured.
    billingStatus = {
      ...billingStatus,
      ready: false,
      premium: false,
      canManage: false,
      reason: "Billing status is unavailable right now."
    };
  }
  renderPremiumPlan();
}

async function startPremiumAction() {
  const needsBillingManagement = billingStatus.canManage && ["incomplete", "past_due", "unpaid", "paused"].includes(billingStatus.subscriptionStatus);
  if ((billingStatus.premium || needsBillingManagement) && !billingStatus.canManage) {
    showToast("Premium is active. Billing management will be available after Stripe is configured.");
    return;
  }
  if (!billingStatus.ready) {
    showToast(billingStatus.reason || "Stripe checkout is not ready yet.");
    return;
  }
  if (!billingStatus.premium && !authUser) {
    closePremiumModal();
    authMode = "login";
    authFeedback = { kind: "success", text: "Sign in or create a free account before subscribing to Premium." };
    openAuthModal();
    return;
  }

  const endpoint = billingStatus.premium || needsBillingManagement ? "/api/billing/portal" : "/api/billing/checkout";
  try {
    const response = await fetch(endpoint, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: "{}"
    });
    const result = await response.json().catch(() => ({}));
    if (!response.ok) throw new Error(result.error || "Stripe could not open the billing page.");
    if (!result.url) throw new Error("Stripe did not return a billing link.");
    window.location.assign(result.url);
  } catch (error) {
    showToast(error.message || "Could not open Stripe billing.");
  }
}

function openCourseModal() {
  const course = state.course || DEFAULT_COURSE;
  $("#course-code").value = course.code || "";
  $("#course-title").value = course.title || "";
  $("#course-term").value = course.term || "Other";
  $("#course-year").value = course.year || "";
  $("#course-start-date").value = course.startDate || "";
  $("#course-end-date").value = course.endDate || "";
  $("#course-timezone").value = course.timezone || "UTC";
  $("#course-modal").hidden = false;
  setTimeout(() => $("#course-code").focus(), 0);
}

function closeCourseModal() {
  $("#course-modal").hidden = true;
}

function openAuthModal() {
  renderAccount();
  $("#auth-modal").hidden = false;
  if (!authUser) setTimeout(() => $("#auth-email").focus(), 0);
}

function closeAuthModal() {
  $("#auth-modal").hidden = true;
}

async function submitWorkspaceToAccount() {
  if (!authUser || !billingStatus.premium) throw new Error("Upgrade to Premium to sync your workspace across devices.");
  const response = await fetch("/api/workspace", {
    method: "PUT",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify(workspacePayload())
  });
  const result = await response.json().catch(() => ({}));
  if (!response.ok) throw new Error(result.error || "Could not save workspace to your account.");
}

async function hydratePremiumWorkspace() {
  if (!authUser || !billingStatus.premium) return;
  const response = await fetch("/api/workspace", { cache: "no-store" });
  const result = await response.json().catch(() => ({}));
  if (!response.ok) throw new Error(result.error || "Could not load your Premium workspace.");
  if (result.workspace) {
    state = { ...state, ...result.workspace, extraction: null, course: result.workspace.course || { ...DEFAULT_COURSE } };
  } else {
    await submitWorkspaceToAccount();
  }
  saveLocalState();
  render();
}

async function handleAuthSubmit(event) {
  event.preventDefault();
  if (authMode === "verify") return;
  const email = $("#auth-email").value.trim();
  const password = $("#auth-password").value;
  authFeedback = null;
  try {
    if (authMode === "forgot") {
      const response = await fetch("/api/auth/password/forgot", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ email })
      });
      const result = await response.json().catch(() => ({}));
      if (!response.ok) throw new Error(result.error || "Could not request a password reset.");
      authFeedback = { kind: "success", text: result.message };
      renderAccount();
      return;
    }

    if (authMode === "reset") {
      const response = await fetch("/api/auth/password/reset", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ token: authResetToken, password })
      });
      const result = await response.json().catch(() => ({}));
      if (!response.ok) throw new Error(result.error || "Could not update your password.");
      authResetToken = "";
      authMode = "login";
      authUser = null;
      $("#auth-password").value = "";
      authFeedback = { kind: "success", text: "Password updated. Sign in with your new password." };
      render();
      return;
    }

    const isRegister = authMode === "register";
    const response = await fetch(isRegister ? "/api/auth/register" : "/api/auth/login", {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ email, password })
    });
    const result = await response.json().catch(() => ({}));
    if (!response.ok) throw new Error(result.error || "Could not sign in.");

    if (isRegister) {
      authVerificationEmail = email;
      authMode = "verify";
      authFeedback = { kind: "success", text: "If this address can be registered, check your inbox for a verification link." };
      renderAccount();
      return;
    }

    authUser = result.user;
    await refreshBillingStatus();
    if (billingStatus.premium) await hydratePremiumWorkspace();
    saveLocalState();
    render();
    closeAuthModal();
    await refreshCalendarStatus();
    showToast(billingStatus.premium
      ? "Signed in and Premium workspace loaded."
      : "Signed in. Upgrade to Premium to sync across devices and use Google Calendar.");
  } catch (error) {
    if (/verify your email/i.test(error.message || "")) {
      authVerificationEmail = email;
      authMode = "verify";
    }
    authFeedback = { kind: "error", text: error.message || "Could not sign in." };
    renderAccount();
  }
}

async function handleAuthLink() {
  const params = new URLSearchParams(window.location.search);
  const verificationToken = params.get("verify");
  const resetToken = params.get("reset");
  if (!verificationToken && !resetToken) return;
  window.history.replaceState({}, "", window.location.pathname);
  if (resetToken) {
    authResetToken = resetToken;
    authMode = "reset";
    authFeedback = null;
    openAuthModal();
    return;
  }
  try {
    const response = await fetch("/api/auth/verify", {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ token: verificationToken })
    });
    const result = await response.json().catch(() => ({}));
    if (!response.ok) throw new Error(result.error || "Could not verify this email.");
    authMode = "login";
    authFeedback = { kind: "success", text: "Email verified. Sign in to save your workspace." };
  } catch (error) {
    authMode = "verify";
    authFeedback = { kind: "error", text: error.message || "Could not verify this email." };
  }
  openAuthModal();
}

async function handleResendVerification() {
  const email = $("#auth-email").value.trim() || authVerificationEmail;
  if (!email) {
    authMode = "login";
    authFeedback = { kind: "error", text: "Enter your email address first, then choose Create account if you still need to register." };
    renderAccount();
    return;
  }
  authVerificationEmail = email;
  try {
    const response = await fetch("/api/auth/verification/request", {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ email })
    });
    const result = await response.json().catch(() => ({}));
    if (!response.ok) throw new Error(result.error || "Could not request a verification email.");
    authFeedback = { kind: "success", text: result.message };
  } catch (error) {
    authFeedback = { kind: "error", text: error.message || "Could not request a verification email." };
  }
  renderAccount();
}

async function handleSignOut() {
  try {
    await fetch("/api/auth/logout", { method: "POST" });
  } catch {
    // The local account view is cleared even if the logout request loses its connection.
  }
  authUser = null;
  saveLocalState();
  closeAuthModal();
  render();
  await refreshBillingStatus();
  await refreshCalendarStatus();
  showToast("Signed out. This browser still has your local planner.");
}

async function initializeAccount() {
  try {
    const response = await fetch("/api/auth/me", { cache: "no-store" });
    const result = await response.json();
    if (result.authenticated) authUser = result.user;
    await refreshBillingStatus();
    if (billingStatus.premium) await hydratePremiumWorkspace();
  } catch {
    // The browser keeps the current local workspace available if the server is offline.
  }
  render();
  await refreshCalendarStatus();
  const callbackResult = new URLSearchParams(window.location.search).get("calendar");
  const billingResult = new URLSearchParams(window.location.search).get("billing");
  if (callbackResult || billingResult) {
    window.history.replaceState({}, "", window.location.pathname);
    if (callbackResult === "connected" && calendarStatus.connected) showToast("Google Calendar connected to this account.");
    else if (callbackResult === "error") showToast("Google Calendar connection did not complete.");
    if (billingResult === "success") {
      await refreshBillingStatus();
      if (billingStatus.premium) {
        try { await hydratePremiumWorkspace(); } catch (error) { showToast(error.message || "Premium is active, but workspace sync needs attention."); }
        showToast("Premium is active. Thanks for subscribing!");
      } else {
        showToast("Payment completed. Premium will activate as soon as Stripe confirms the subscription.");
      }
    } else if (billingResult === "cancelled") {
      showToast("Checkout was cancelled. Your free planner is unchanged.");
    }
  }
}

function openDeadlineModal(id = null, candidateId = null) {
  const deadline = id ? state.deadlines.find((item) => item.id === id) : null;
  const candidate = candidateId ? state.extraction?.candidates?.find((item) => item.id === candidateId) : null;
  $("#deadline-form").reset();
  $("#deadline-id").value = deadline?.id || "";
  $("#candidate-id").value = candidate?.id || "";
  $("#deadline-title").value = deadline?.title || candidate?.title || "";
  $("#deadline-date").value = deadline?.date || candidate?.date || "";
  $("#deadline-type").value = deadline?.type || candidate?.type || "assignment";
  $("#deadline-source").value = deadline?.source || (candidate ? `Syllabus, p. ${candidate.sourcePage} · ${candidate.sourceExcerpt}`.slice(0, 140) : "");
  $("#modal-title").textContent = deadline ? "Edit deadline" : candidate ? "Review extracted deadline" : "Add a deadline";
  $("#save-deadline-button").textContent = candidate ? "Approve deadline" : deadline ? "Save changes" : "Save deadline";
  $("#delete-deadline-button").hidden = !deadline;
  $("#deadline-modal").hidden = false;
  updateCalendarModalActions();
  setTimeout(() => $("#deadline-title").focus(), 0);
}

function updateCalendarModalActions() {
  const actions = $("#calendar-modal-actions");
  const connected = calendarStatus.connected;
  actions.hidden = !connected;
  if (!connected) return;
  const id = $("#deadline-id").value;
  const deadline = state.deadlines.find((item) => item.id === id);
  $("#calendar-sync-button").textContent = deadline?.googleEventId
    ? "Save changes and update calendar"
    : "Save and add to Google Calendar";
  $("#remove-calendar-event-button").hidden = !deadline?.googleEventId;
}

async function refreshCalendarStatus() {
  try {
    const response = await fetch("/api/google/status", { cache: "no-store" });
    const status = await response.json();
    calendarStatus = status;
    const dot = $("#calendar-status-dot");
    dot.classList.toggle("connected", status.connected);
    dot.classList.toggle("not-configured", !status.configured);
    $("#calendar-status-copy").textContent = status.connected
      ? "Connected · primary calendar"
      : status.requiresPremium ? "Google Calendar is a Premium feature"
        : status.requiresLogin ? "Sign in to connect your calendar" : status.configured ? "Not connected yet" : "Calendar connection needs setup";
    $("#calendar-connect-button").hidden = status.connected;
    $("#calendar-connect-button").textContent = status.requiresPremium ? "Upgrade to Premium" : "Connect Google Calendar";
    $("#calendar-connect-button").disabled = status.requiresPremium
      ? false
      : status.requiresLogin ? !billingStatus.ready : !status.configured;
    $("#calendar-disconnect-button").hidden = !status.connected;
    $("#calendar-note").textContent = status.connected
      ? "Each event is added only when you choose to sync it. Re-syncing updates the same event."
      : status.requiresPremium
        ? "Premium includes calendar sync for deadlines you have reviewed and approved."
      : status.configured
        ? status.requiresLogin
          ? "Sign in to save an encrypted Google connection to your Termboard account."
          : "Connect once, then add or update each approved deadline from its review window."
        : "Set Google OAuth credentials and APP_ENCRYPTION_KEY in .env to enable this connection.";
    updateCalendarModalActions();
  } catch {
    calendarStatus = { configured: false, connected: false };
    $("#calendar-status-copy").textContent = "Start the local server to check calendar status.";
    $("#calendar-note").textContent = "Google Calendar controls appear when the Termboard server is running.";
    $("#calendar-connect-button").disabled = true;
  }
}

async function syncDeadline(id) {
  const deadline = state.deadlines.find((item) => item.id === id);
  if (!deadline) return;
  if (!calendarStatus.connected) {
    showToast("Connect Google Calendar first.");
    return;
  }
  if (!deadline.googleEventId || !deadline.googleEventKey) {
    try {
      deadline.googleEventId = randomBase32HexId();
      deadline.googleEventKey = randomSecretHex();
      saveState();
    } catch {
      showToast("Secure random IDs are unavailable in this browser. Open Termboard at 127.0.0.1 or HTTPS.");
      return;
    }
  }
  try {
    const response = await fetch("/api/google/sync", {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ deadline: {
        id: deadline.id,
        title: deadline.title,
        type: deadline.type,
        date: deadline.date,
        course: state.course.title ? `${state.course.code} · ${state.course.title}` : state.course.code,
        courseCode: state.course.code,
        source: deadline.source || "",
        googleEventId: deadline.googleEventId,
        googleEventKey: deadline.googleEventKey
      } })
    });
    const result = await response.json();
    if (!response.ok) throw new Error(result.error || "Calendar sync failed.");
    deadline.googleEventId = result.googleEventId;
    deadline.calendarSyncedAt = new Date().toISOString();
    saveState();
    render();
    showToast(result.action === "updated" ? "Google Calendar event updated." : "Added to Google Calendar.");
  } catch (error) {
    showToast(error.message || "Could not sync this deadline.");
    if (/connect|authorization|access/i.test(error.message || "")) refreshCalendarStatus();
  }
}

async function removeCalendarEvent(id) {
  const deadline = state.deadlines.find((item) => item.id === id);
  if (!deadline?.googleEventId) return;
  if (!window.confirm(`Remove “${deadline.title}” from your Google Calendar? The deadline will stay in Termboard.`)) return;
  try {
    const response = await fetch(`/api/google/events/${encodeURIComponent(id)}`, {
      method: "DELETE",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ googleEventId: deadline.googleEventId, googleEventKey: deadline.googleEventKey })
    });
    const result = await response.json();
    if (!response.ok && response.status !== 404) throw new Error(result.error || "Could not remove the calendar event.");
    delete deadline.googleEventId;
    delete deadline.googleEventKey;
    delete deadline.calendarSyncedAt;
    saveState();
    openDeadlineModal(id);
    showToast(response.status === 404 ? "No linked event remained in Google Calendar." : "Removed the linked calendar event.");
  } catch (error) {
    showToast(error.message || "Could not remove the calendar event.");
  }
}

function closeDeadlineModal() {
  $("#deadline-modal").hidden = true;
}

function showToast(message) {
  const toast = $("#toast");
  toast.textContent = message;
  toast.classList.add("visible");
  clearTimeout(toastTimer);
  toastTimer = setTimeout(() => toast.classList.remove("visible"), 3300);
}

function formatBytes(bytes) {
  if (bytes < 1024 * 1024) return `${Math.max(1, Math.round(bytes / 1024))} KB`;
  return `${(bytes / (1024 * 1024)).toFixed(1)} MB`;
}

function randomBase32HexId() {
  const bytes = new Uint8Array(20);
  window.crypto.getRandomValues(bytes);
  const alphabet = "0123456789abcdefghijklmnopqrstuv";
  let bits = 0;
  let value = 0;
  let result = "";
  for (const byte of bytes) {
    value = (value << 8) | byte;
    bits += 8;
    while (bits >= 5) {
      bits -= 5;
      result += alphabet[(value >> bits) & 31];
    }
    value &= (1 << bits) - 1;
  }
  return `tb${result}`;
}

function randomSecretHex() {
  const bytes = new Uint8Array(32);
  window.crypto.getRandomValues(bytes);
  return [...bytes].map((byte) => byte.toString(16).padStart(2, "0")).join("");
}

$("#deadline-form").addEventListener("submit", (event) => {
  event.preventDefault();
  const id = $("#deadline-id").value;
  const candidateId = $("#candidate-id").value;
  const existing = id ? state.deadlines.find((item) => item.id === id) : null;
  const next = {
    ...existing,
    id: id || `d-${Date.now()}`,
    title: $("#deadline-title").value.trim(),
    type: $("#deadline-type").value,
    date: $("#deadline-date").value,
    source: $("#deadline-source").value.trim()
  };
  if (!next.title || !next.date) return;
  const shouldSync = syncAfterSave;
  syncAfterSave = false;
  if (id) state.deadlines = state.deadlines.map((item) => item.id === id ? next : item);
  else state.deadlines.push(next);
  if (candidateId && state.extraction) {
    state.extraction.candidates = state.extraction.candidates.filter((item) => item.id !== candidateId);
  }
  saveState();
  closeDeadlineModal();
  render();
  showToast(candidateId ? "Deadline reviewed and added." : id ? "Deadline updated." : "Deadline added to your term.");
  if (shouldSync) syncDeadline(next.id);
});

$("#delete-deadline-button").addEventListener("click", () => {
  const id = $("#deadline-id").value;
  const deadline = state.deadlines.find((item) => item.id === id);
  if (deadline?.googleEventId && !window.confirm("This deletes the deadline from Termboard only. Its event will stay in Google Calendar. Continue?")) return;
  state.deadlines = state.deadlines.filter((item) => item.id !== id);
  saveState();
  closeDeadlineModal();
  render();
  showToast("Deadline removed.");
});

$("#add-deadline-button").addEventListener("click", () => openDeadlineModal());
$("#add-another-button").addEventListener("click", () => openDeadlineModal());
$("#cancel-button").addEventListener("click", closeDeadlineModal);
$("#modal-close").addEventListener("click", closeDeadlineModal);
$("#deadline-modal").addEventListener("click", (event) => {
  if (event.target === $("#deadline-modal")) closeDeadlineModal();
});
$("#course-settings-button").addEventListener("click", openCourseModal);
$("#term-settings-button").addEventListener("click", openCourseModal);
$("#course-modal-close").addEventListener("click", closeCourseModal);
$("#course-cancel").addEventListener("click", closeCourseModal);
$("#course-modal").addEventListener("click", (event) => {
  if (event.target === $("#course-modal")) closeCourseModal();
});
$("#course-form").addEventListener("submit", (event) => {
  event.preventDefault();
  const startDate = $("#course-start-date").value;
  const endDate = $("#course-end-date").value;
  if (startDate && endDate && endDate < startDate) {
    showToast("Term end date must come after the Week 1 start date.");
    return;
  }
  const startYear = startDate ? Number(startDate.slice(0, 4)) : null;
  const enteredYear = Number($("#course-year").value) || null;
  state.course = {
    code: $("#course-code").value.trim(),
    title: $("#course-title").value.trim(),
    term: $("#course-term").value,
    year: startYear || enteredYear,
    startDate,
    endDate,
    timezone: $("#course-timezone").value.trim() || "UTC"
  };
  saveState();
  closeCourseModal();
  render();
  showToast(startDate ? "Course details saved. Relative week dates can now be resolved." : "Course details saved. Add the Week 1 start date to resolve relative weeks.");
});
$("#auth-open-button").addEventListener("click", openAuthModal);
$("#premium-open-button").addEventListener("click", openPremiumModal);
$("#premium-modal-close").addEventListener("click", closePremiumModal);
$("#premium-modal").addEventListener("click", (event) => {
  if (event.target === $("#premium-modal")) closePremiumModal();
});
$("#premium-checkout-button").addEventListener("click", startPremiumAction);
$("#auth-modal-close").addEventListener("click", closeAuthModal);
$("#auth-modal").addEventListener("click", (event) => {
  if (event.target === $("#auth-modal")) closeAuthModal();
});
$("#auth-form").addEventListener("submit", handleAuthSubmit);
$("#auth-mode-toggle").addEventListener("click", () => {
  authMode = authMode === "login" ? "register" : "login";
  authFeedback = null;
  renderAccount();
});
$("#auth-forgot-button").addEventListener("click", () => {
  authMode = "forgot";
  authFeedback = null;
  renderAccount();
});
$("#auth-back-button").addEventListener("click", () => {
  authMode = "login";
  authResetToken = "";
  authFeedback = null;
  renderAccount();
});
$("#auth-verification-back").addEventListener("click", () => {
  authMode = "login";
  authFeedback = null;
  renderAccount();
});
$("#auth-verification-resend").addEventListener("click", handleResendVerification);
$("#auth-signout-button").addEventListener("click", handleSignOut);
$("#calendar-sync-button").addEventListener("click", () => {
  const form = $("#deadline-form");
  if (!form.reportValidity()) return;
  syncAfterSave = true;
  form.requestSubmit();
});
$("#remove-calendar-event-button").addEventListener("click", () => removeCalendarEvent($("#deadline-id").value));
$("#calendar-connect-button").addEventListener("click", () => {
  if (calendarStatus.requiresPremium) {
    openPremiumModal();
    return;
  }
  if (calendarStatus.requiresLogin) {
    openAuthModal();
    return;
  }
  if (!calendarStatus.configured) {
    showToast("Add Google OAuth credentials to .env, then restart the server.");
    return;
  }
  window.location.assign("/api/google/connect");
});
$("#calendar-disconnect-button").addEventListener("click", async () => {
  if (!window.confirm("Disconnect Google Calendar and revoke this Termboard connection? Existing calendar events will stay on your calendar.")) return;
  try {
    const response = await fetch("/api/google/disconnect", { method: "POST" });
    const result = await response.json();
    if (!response.ok) throw new Error(result.error || "Could not disconnect Google Calendar.");
    await refreshCalendarStatus();
    showToast("Google Calendar disconnected. Existing events were left in your calendar.");
  } catch (error) {
    showToast(error.message || "Could not disconnect Google Calendar.");
  }
});
document.addEventListener("keydown", (event) => {
  if (event.key !== "Escape") return;
  if (!$("#deadline-modal").hidden) closeDeadlineModal();
  if (!$("#course-modal").hidden) closeCourseModal();
  if (!$("#auth-modal").hidden) closeAuthModal();
  if (!$("#premium-modal").hidden) closePremiumModal();
});

$("#syllabus-input").addEventListener("change", async (event) => {
  const file = event.target.files?.[0];
  if (!file) return;
  const isPdf = file.type === "application/pdf" || file.name.toLowerCase().endsWith(".pdf");
  if (!isPdf) {
    event.target.value = "";
    showToast("Choose a PDF syllabus to continue.");
    return;
  }
  if (file.size > 20 * 1024 * 1024) {
    event.target.value = "";
    showToast("This first version supports PDFs up to 20 MB.");
    return;
  }
  event.target.value = "";
  state.syllabus = { name: file.name, size: file.size, selectedAt: new Date().toISOString() };
  state.extraction = { filename: file.name, candidates: [], pages: [], warning: "Sending the PDF to the local Termboard server for text extraction." };
  saveState();
  render();
  $("#upload-button").disabled = true;
  showToast("Reading the PDF page by page…");
  try {
    const response = await fetch("/api/extract", {
      method: "POST",
      headers: {
        "Content-Type": "application/pdf",
        "X-Filename": encodeURIComponent(file.name),
        "X-Term-Year": state.course.year ? String(state.course.year) : "",
        "X-Term-Start-Date": state.course.startDate || "",
        "X-Term-End-Date": state.course.endDate || ""
      },
      body: file
    });
    const result = await response.json();
    if (!response.ok) {
      state.extraction = { filename: file.name, warning: result.error || "This PDF could not be read.", pages: result.pages || [], candidates: [], error: true, ocrPages: result.ocrPages || 0 };
      if (result.pages?.length) {
        state.extraction.pageCount = result.pages.length;
        state.extraction.method = "text";
      }
      state.syllabus.pageCount = result.pages?.length || 0;
      saveState();
      render();
      showToast(result.error || "This PDF could not be read.");
      return;
    }
    state.syllabus.pageCount = result.pageCount;
    state.extraction = result;
    saveState();
    render();
    showToast(`${result.candidates.length} candidate deadline${result.candidates.length === 1 ? "" : "s"} ready for review.`);
  } catch (error) {
    state.extraction = {
      filename: file.name,
      candidates: [],
      pages: [],
      warning: "Could not reach the Termboard server. Start it with npm start, then open http://127.0.0.1:4174."
    };
    render();
    showToast("Could not reach the local PDF server.");
  } finally {
    $("#upload-button").disabled = false;
  }
});

$("#upload-button").addEventListener("click", () => $("#syllabus-input").click());
$("#replace-file-button").addEventListener("click", () => $("#syllabus-input").click());
$("#view-all-button").addEventListener("click", () => {
  activeFilter = "all";
  selectedWeek = null;
  render();
  $("#deadlines").scrollIntoView({ behavior: "smooth", block: "start" });
});
$("#add-course-button").addEventListener("click", () => showToast("Multi-course support is planned for a later step."));
$("#candidate-list").addEventListener("click", (event) => {
  const button = event.target.closest("[data-add-candidate]");
  if (button) openDeadlineModal(null, button.dataset.addCandidate);
});
$("#dismiss-extraction").addEventListener("click", () => {
  state.extraction = null;
  renderExtraction();
});
$(".deadline-tabs").addEventListener("click", (event) => {
  const tab = event.target.closest("[data-filter]");
  if (!tab) return;
  activeFilter = tab.dataset.filter;
  selectedWeek = null;
  render();
});

render();
initializePwa();
initializeAccount();
handleAuthLink();
