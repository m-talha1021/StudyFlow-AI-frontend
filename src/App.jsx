import {
  useEffect,
  useRef,
  useState,
  lazy,
  Suspense,
} from "react";
import { getFirebase } from "./firebase";


import { LOGO_PNG_DATA_URI } from "./logoPng.js";
import { AGENT_ICON_DATA_URI } from "./agentIcon.js";
import { mindmapToText } from "./mindmapText.js";
import { detectAIText, aiDetectionReportAsText, remainingAIDetectorChecks, recordAIDetectorCheck, AI_DETECTOR_DAILY_LIMIT } from "./plagiarism.js";
import { getPlanId, SAMPLE_LECTURE_TEXT } from "./planUtils.js";


import "./App.css";
import "./Transcribing.css";

// ROUND 84 — code-split the first-load bundle. The sections below are only
// rendered on demand (a sub-view, the Planner, or after a mind map is
// generated), so they load as separate chunks the first time they are
// needed instead of shipping in the 1 MB main bundle. The tiny values
// (getPlanId, SAMPLE_LECTURE_TEXT) live in planUtils.js so the lazy
// modules stay out of the first paint entirely.
const MindMap = lazy(() => import("./MindMap.jsx"));
const StudyPlannerPage = lazy(() =>
  import("./Planner.jsx").then((m) => ({ default: m.StudyPlannerPage }))
);
const PlansPage = lazy(() =>
  import("./phase2.jsx").then((m) => ({ default: m.PlansPage }))
);
const SettingsPage = lazy(() =>
  import("./phase2.jsx").then((m) => ({ default: m.SettingsPage }))
);
const PrivacyPolicyPage = lazy(() =>
  import("./phase2.jsx").then((m) => ({ default: m.PrivacyPolicyPage }))
);
const TermsOfServicePage = lazy(() =>
  import("./phase2.jsx").then((m) => ({ default: m.TermsOfServicePage }))
);
const AboutPage = lazy(() =>
  import("./phase2.jsx").then((m) => ({ default: m.AboutPage }))
);
const OnboardingModal = lazy(() =>
  import("./phase2.jsx").then((m) => ({ default: m.OnboardingModal }))
);
const DashboardAnalytics = lazy(() =>
  import("./Analytics.jsx").then((m) => ({ default: m.DashboardAnalytics }))
);

// Minimal fallback while a lazy chunk loads (first visit to a sub-view).
function LazyPageFallback() {
  return (
    <div style={{ padding: "48px 24px", textAlign: "center" }}>Loading…</div>
  );
}

// ========================================================
// BACKEND API
// ========================================================

const API_BASE_URL =
  (import.meta.env?.VITE_API_BASE_URL ||
    "https://studyque-backend.vercel.app").replace(/\/+$/, "");

// ========================================================
// API HELPER
// ========================================================

// Auth contract with the backend: every backend call carries the
// signed-in user's Firebase ID token as a Bearer token. If nobody is
// signed in (or the token cannot be read), do NOT crash — send the
// request without a token and let the backend answer 401, which is
// turned into a friendly "please sign in" message below.
const fetchIdToken = async () => {
  const fb = await getFirebase();
  try {
    const currentUser = fb.auth?.currentUser;
    if (currentUser) {
      return await fb.getIdToken(currentUser);
    }
  } catch {
    return null;
  }
  return null;
};

const apiRequest = async (endpoint, options = {}) => {
  const isFormData =
    typeof FormData !== "undefined" &&
    options.body instanceof FormData;

  const authToken = await fetchIdToken();

  let response;

  try {
    response = await fetch(
      `${API_BASE_URL}${endpoint}`,
      {
        ...options,

        headers: {
          ...(isFormData
            ? {}
            : {
              "Content-Type":
                "application/json",
            }),

          ...(options.headers || {}),

          ...(authToken
            ? { Authorization: `Bearer ${authToken}` }
            : {}),
        },
      }
    );
  } catch (error) {
    // Preserve intentional request cancellation. Do not turn an AbortError
    // into a misleading network-connection error.
    if (error?.name === "AbortError" || options.signal?.aborted) {
      throw new DOMException("The request was cancelled.", "AbortError");
    }

    // A rejected fetch (CORS, oversized upload, or offline) surfaces
    // in the browser only as "Failed to fetch".
    throw new Error(
      "Could not reach the server. Check your internet connection and try again."
    );
  }

  let data;

  try {
    data = await response.json();
  } catch {
    throw new Error(
      `Server returned an invalid response (${response.status}).`
    );
  }

  // A 429 means the daily quota for the user's plan is used up.
  // Surface a friendly message that points at Plans / coming-soon Pro
  // instead of the backend's raw error, and tell the app (via a
  // window event) so it can show a banner with a link to Plans.
  if (response.status === 429) {
    const quotaError = new Error(
      "You've reached today's Free plan limit. OR Upgrade your Plan"
    );
    quotaError.quotaExceeded = true;
    if (typeof window !== "undefined") {
      window.dispatchEvent(new CustomEvent("studyflow:quota-exceeded"));
    }
    throw quotaError;
  }

  // A 401 means the backend needs a signed-in user (no token, or an
  // expired/invalid one). Surface a friendly sign-in message instead of
  // the backend's raw error.
  if (response.status === 401) {
    throw new Error(
      "Please sign in to continue. Your session may have expired — sign in again and try once more."
    );
  }

  if (!response.ok || data.success === false) {
    const baseMessage =
      data.error ||
      data.message ||
      `Request failed with status ${response.status}.`;

    throw new Error(
      data.details ? `${baseMessage} (${data.details})` : baseMessage
    );
  }

  return data;
};

// Stream a server-sent-events response (currently
// /api/generate-stream) and render tokens progressively. Returns the
// same shape as apiRequest ({success, result, language, provider,
// model}) once the done event arrives, so callers keep their existing
// result handling.
//
// Fallback contract: if the stream cannot START (network error, a
// non-SSE answer, or an empty stream) the thrown error has
// `canFallback = true` and the caller should retry the same call
// non-streaming. Once the first token has arrived (`streamStarted`),
// the error is final — the partial text stays on screen and the
// caller surfaces the error instead of retrying (retrying would
// spend a second quota unit for the same generation).
const apiRequestStream = async (endpoint, options = {}, callbacks = {}) => {
  const authToken = await fetchIdToken();
  const { onToken, onRestart } = callbacks;

  let response;
  try {
    response = await fetch(
      `${API_BASE_URL}${endpoint}`,
      {
        ...options,
        headers: {
          "Content-Type": "application/json",
          ...(options.headers || {}),
          ...(authToken
            ? { Authorization: `Bearer ${authToken}` }
            : {}),
          Accept: "text/event-stream",
        },
      }
    );
  } catch (error) {
    if (error?.name === "AbortError" || options.signal?.aborted) {
      throw new DOMException("The request was cancelled.", "AbortError");
    }
    const fallbackError = new Error(
      "Could not reach the server. Check your internet connection and try again."
    );
    fallbackError.canFallback = true;
    throw fallbackError;
  }

  const contentType = response.headers.get("content-type") || "";
  if (!response.ok || !contentType.includes("text/event-stream")) {
    // A JSON error answer (401/429/500) is definitive — surface it the
    // same way apiRequest does. Anything else (e.g. a 404 from a stale
    // deploy) falls back to the non-streaming endpoint.
    let data = null;
    try {
      data = await response.json();
    } catch {
      data = null;
    }
    if (data && typeof data === "object") {
      if (response.status === 429) {
        const quotaError = new Error(
          "You've reached today's Free plan limit. OR Upgrade your Plan"
        );
        quotaError.quotaExceeded = true;
        if (typeof window !== "undefined") {
          window.dispatchEvent(new CustomEvent("studyflow:quota-exceeded"));
        }
        throw quotaError;
      }
      if (response.status === 401) {
        throw new Error(
          "Please sign in to continue. Your session may have expired — sign in again and try once more."
        );
      }
      if (!response.ok || data.success === false) {
        const baseMessage =
          data.error ||
          data.message ||
          `Request failed with status ${response.status}.`;
        throw new Error(
          data.details ? `${baseMessage} (${data.details})` : baseMessage
        );
      }
    }
    const fallbackError = new Error(
      `Server returned an invalid response (${response.status}).`
    );
    fallbackError.canFallback = true;
    throw fallbackError;
  }

  // The stream is live. Read SSE `data:` lines; a line can split
  // across network chunks, so buffer until each newline.
  const reader = response.body.getReader();
  const decoder = new TextDecoder();
  let buffer = "";
  let fullText = "";
  let streamStarted = false;
  let done = null;
  try {
    for (;;) {
      const { value, done: readerDone } = await reader.read();
      if (readerDone) break;
      buffer += decoder.decode(value, { stream: true });
      let newlineIndex;
      while ((newlineIndex = buffer.indexOf("\n")) >= 0) {
        const line = buffer.slice(0, newlineIndex).trim();
        buffer = buffer.slice(newlineIndex + 1);
        if (!line.startsWith("data:")) continue;
        let event;
        try {
          event = JSON.parse(line.slice(5).trim());
        } catch {
          continue;
        }
        if (event.type === "token" && typeof event.text === "string") {
          streamStarted = true;
          fullText += event.text;
          onToken?.(event.text);
        } else if (event.type === "restart") {
          fullText = "";
          onRestart?.();
        } else if (event.type === "done") {
          done = event;
        } else if (event.type === "error") {
          const streamError = new Error(
            event.message || "Could not generate the result."
          );
          streamError.streamStarted = streamStarted;
          throw streamError;
        }
      }
    }
  } catch (error) {
    if (error?.name === "AbortError" || options.signal?.aborted) {
      throw new DOMException("The request was cancelled.", "AbortError");
    }
    if (error && typeof error === "object") {
      if (error.streamStarted === undefined) {
        error.streamStarted = streamStarted;
      }
      if (error.canFallback === undefined) {
        error.canFallback = !error.streamStarted;
      }
      throw error;
    }
    const streamError = new Error(
      error?.message || "Could not generate the result."
    );
    streamError.streamStarted = streamStarted;
    streamError.canFallback = !streamStarted;
    throw streamError;
  } finally {
    try {
      reader.cancel();
    } catch {
      // Already closed.
    }
  }

  if (!done) {
    // The stream ended without a done event. If nothing arrived, the
    // non-streaming endpoint may still work — let the caller fall back.
    const streamError = new Error("The AI did not generate a result.");
    streamError.streamStarted = streamStarted;
    streamError.canFallback = !streamStarted;
    throw streamError;
  }

  return {
    success: true,
    result: fullText,
    language: done.language || "english",
    provider: done.provider,
    model: done.model,
  };
};

// ========================================================
// AUDIO CHUNKING FOR LARGE LECTURES
// ========================================================
//
// Vercel Functions reject request bodies larger than about 4.5 MB.
// Keep direct multipart uploads safely below that limit. Larger audio
// and video files are decoded in the browser and sent as short WAV parts.
// The original recording can be up to 100 MB; each part stays small enough
// to pass through the serverless request-size limit.

const MAX_TRANSCRIPTION_FILE_SIZE = 100 * 1024 * 1024;
const DIRECT_UPLOAD_LIMIT = 4 * 1024 * 1024;
const TRANSCRIPTION_SEGMENT_SECONDS = 55;
const TRANSCRIPTION_SAMPLE_RATE = 16000;

// Languages written right-to-left, so the transcript is edited in RTL mode.
const RTL_TRANSCRIPTION_LANGUAGES = [
  "urdu", "arabic", "persian", "pashto", "sindhi", "dari",
  "hebrew", "yiddish", "kurdish", "kashmiri", "balochi",
];

const toMono16k = (audioBuffer) => {
  const channelCount = audioBuffer.numberOfChannels;
  const sourceLength = audioBuffer.length;
  const ratio = audioBuffer.sampleRate / TRANSCRIPTION_SAMPLE_RATE;
  const targetLength = Math.max(1, Math.floor(sourceLength / ratio));
  const result = new Float32Array(targetLength);

  const channelData = [];
  for (let channel = 0; channel < channelCount; channel += 1) {
    channelData.push(audioBuffer.getChannelData(channel));
  }

  for (let index = 0; index < targetLength; index += 1) {
    const position = index * ratio;
    const lower = Math.floor(position);
    const upper = Math.min(lower + 1, sourceLength - 1);
    const fraction = position - lower;

    let sum = 0;
    for (let channel = 0; channel < channelCount; channel += 1) {
      const data = channelData[channel];
      sum += data[lower] * (1 - fraction) + data[upper] * fraction;
    }

    result[index] = sum / channelCount;
  }

  return result;
};

const encodeWavBlob = (samples, sampleRate) => {
  const buffer = new ArrayBuffer(44 + samples.length * 2);
  const view = new DataView(buffer);

  const writeString = (offset, value) => {
    for (let index = 0; index < value.length; index += 1) {
      view.setUint8(offset + index, value.charCodeAt(index));
    }
  };

  writeString(0, "RIFF");
  view.setUint32(4, 36 + samples.length * 2, true);
  writeString(8, "WAVE");
  writeString(12, "fmt ");
  view.setUint32(16, 16, true);
  view.setUint16(20, 1, true);
  view.setUint16(22, 1, true);
  view.setUint32(24, sampleRate, true);
  view.setUint32(28, sampleRate * 2, true);
  view.setUint16(32, 2, true);
  view.setUint16(34, 16, true);
  writeString(36, "data");
  view.setUint32(40, samples.length * 2, true);

  let offset = 44;
  for (let index = 0; index < samples.length; index += 1, offset += 2) {
    const sample = Math.max(-1, Math.min(1, samples[index]));
    view.setInt16(offset, sample < 0 ? sample * 0x8000 : sample * 0x7fff, true);
  }

  return new Blob([view], { type: "audio/wav" });
};

const decodeAudioFile = async (file) => {
  const AudioContextClass = window.AudioContext || window.webkitAudioContext;

  if (!AudioContextClass) {
    throw new Error("This browser cannot decode audio for large uploads. Try a smaller file or a different browser.");
  }

  const audioContext = new AudioContextClass();

  try {
    const arrayBuffer = await file.arrayBuffer();
    return await audioContext.decodeAudioData(arrayBuffer);
  } catch {
    throw new Error("This audio or video format could not be decoded in the browser. Try converting it to MP3 or WAV first.");
  } finally {
    audioContext.close();
  }
};

const transcribeFileInSegments = async (file, onProgress, forcedLanguage) => {
  const audioBuffer = await decodeAudioFile(file);
  const pcm = toMono16k(audioBuffer);

  const segmentLength = TRANSCRIPTION_SAMPLE_RATE * TRANSCRIPTION_SEGMENT_SECONDS;
  const totalSegments = Math.max(1, Math.ceil(pcm.length / segmentLength));
  const baseName = file.name.replace(/\.[^.]+$/, "");
  const transcripts = new Array(totalSegments).fill("");
  let language = forcedLanguage || "unknown";
  let completedSegments = 0;

  const transcribeSegment = async (index, languageForSegment) => {
    const start = index * segmentLength;
    const segment = pcm.subarray(start, Math.min(start + segmentLength, pcm.length));
    const wavBlob = encodeWavBlob(segment, TRANSCRIPTION_SAMPLE_RATE);
    const formData = new FormData();
    formData.append("file", wavBlob, `${baseName}-part-${index + 1}.wav`);
    if (
      languageForSegment &&
      languageForSegment !== "unknown" &&
      languageForSegment !== "mixed"
    ) {
      formData.append("language", languageForSegment);
    }
    const data = await apiRequest("/api/transcribe", {
      method: "POST",
      body: formData,
    });
    transcripts[index] = data.transcript?.trim() || "";
    completedSegments += 1;
    if (onProgress) onProgress(completedSegments, totalSegments);
    return data;
  };

  let firstRemainingSegment = 0;
  if (!forcedLanguage && totalSegments > 1) {
    // In auto mode, transcribe the first segment alone so its detected
    // language can lock the rest (prevents language drift). After that,
    // segments are independent and can run in parallel.
    const firstData = await transcribeSegment(0, language);
    if (firstData.language && firstData.language !== "unknown") {
      language = firstData.language;
    }
    firstRemainingSegment = 1;
  }

  const remainingIndexes = [];
  for (let index = firstRemainingSegment; index < totalSegments; index += 1) {
    remainingIndexes.push(index);
  }

  // Three at a time is a large speedup for long lectures without flooding
  // the provider/backend with every segment at once.
  const concurrency = 3;
  let cursor = 0;
  const workers = Array.from(
    { length: Math.min(concurrency, remainingIndexes.length) },
    async () => {
      while (cursor < remainingIndexes.length) {
        const index = remainingIndexes[cursor];
        cursor += 1;
        const data = await transcribeSegment(index, language);
        if (data.language && data.language !== "unknown") {
          language = data.language;
        }
      }
    }
  );
  await Promise.all(workers);

  return {
    transcript: transcripts.filter(Boolean).join(" ").trim(),
    language,
  };
};

// ========================================================
// AUTH UI
// ========================================================

function BrandMark() {
  return (
    <div className="brand-mark">
      <img src="/favicon.svg" alt="StudyQue" />
      <span><b>StudyQue</b></span>
    </div>
  );
}

// ROUND 73: site links menu — the same 5 links on the welcome page
// (below the feature cards) and at the bottom of the logged-in
// workspace, so the footers only keep their copyright line.
// ROUND 74: rich footer — brand column + STUDY TOOLS / EXPLORE / LEGAL
// columns + bottom credit row, styled after the reference footer the
// user sent. One shared component for the welcome page and every
// logged-in view; the AuthPage footer is untouched. Only real
// destinations are linked — nothing invented.
const FOOTER_TOOLS = [
  { label: "Lecture Transcribing", detailTitle: "Lecture Transcribing", target: "transcribing-section" },
  { label: "Summaries", detailTitle: "Summaries", mode: "summary" },
  { label: "Flashcards", detailTitle: "Flashcards", mode: "flashcards" },
  { label: "Quizzes", detailTitle: "Quizzes", mode: "quiz" },
  { label: "Mind Map", detailTitle: "Mind Map", mode: "mindmap" },
  { label: "Study Planner", detailTitle: "Study Planner", view: "planner" },
  { label: "Plagiarism Checker", detailTitle: "Plagiarism Checker", mode: "ai-detector" },
];

function RichFooter({ loggedIn, onTool, onPricing, onFeatures, onFeedback, onPrivacy, onTerms, onHistory, onAbout }) {
  return (
    <footer className="rich-footer">
      <div className="rich-footer-grid">
        <div className="rich-footer-brand">
          <BrandMark />
          <p>Turn lectures into summaries, quizzes, flashcards and mind maps — study smarter with AI.</p>
          <span className="rich-footer-status">
            <span className="rich-footer-status-dot" aria-hidden="true" />
            Live now
          </span>
          {/* Round 106: social links under the "Live now" pill — GitHub
              profile + email for now. Instagram/X/LinkedIn/TikTok need
              his handles first; never link invented profiles. */}
          <div className="rich-footer-social">
            <a href="https://github.com/m-talha1021" target="_blank" rel="noreferrer" aria-label="Muhammad Talha on GitHub">
              <svg viewBox="0 0 24 24" aria-hidden="true"><path d="M12 .297c-6.63 0-12 5.373-12 12 0 5.303 3.438 9.8 8.205 11.385.6.113.82-.258.82-.577 0-.285-.01-1.04-.015-2.04-3.338.724-4.042-1.61-4.042-1.61C4.422 18.07 3.633 17.7 3.633 17.7c-1.087-.744.084-.729.084-.729 1.205.084 1.838 1.236 1.838 1.236 1.07 1.835 2.809 1.305 3.495.998.108-.776.417-1.305.76-1.605-2.665-.3-5.466-1.332-5.466-5.93 0-1.31.465-2.38 1.235-3.22-.135-.303-.54-1.523.105-3.176 0 0 1.005-.322 3.3 1.23.96-.267 1.98-.399 3-.405 1.02.006 2.04.138 3 .405 2.28-1.552 3.285-1.23 3.285-1.23.645 1.653.24 2.873.12 3.176.765.84 1.23 1.91 1.23 3.22 0 4.61-2.805 5.625-5.475 5.92.42.36.81 1.096.81 2.22 0 1.606-.015 2.896-.015 3.286 0 .315.21.69.825.57C20.565 22.092 24 17.592 24 12.297c0-6.627-5.373-12-12-12" /></svg>
            </a>
            <a href="mailto:0562talha@gmail.com" aria-label="Email StudyQue">
              <svg viewBox="0 0 24 24" aria-hidden="true"><path d="M20 4H4c-1.1 0-1.99.9-1.99 2L2 18c0 1.1.9 2 2 2h16c1.1 0 2-.9 2-2V6c0-1.1-.9-2-2-2zm0 4-8 5-8-5V6l8 5 8-5v2z" /></svg>
            </a>
          </div>
        </div>
        <nav className="rich-footer-col" aria-label="Study tools">
          <h3>Study Tools</h3>
          {FOOTER_TOOLS.map((tool) => (
            <button type="button" key={tool.label} onClick={() => onTool(tool)}>
              {tool.label}
            </button>
          ))}
        </nav>
        <nav className="rich-footer-col" aria-label="Explore">
          <h3>Explore</h3>
          <button type="button" onClick={onAbout}>About</button>
          <button type="button" onClick={onPricing}>Pricing</button>
          <button type="button" onClick={onFeatures}>Features</button>
          {loggedIn && (
            <button type="button" onClick={onFeedback}>Feedback</button>
          )}
          {loggedIn && (
            <button type="button" onClick={onHistory}>Content History</button>
          )}
        </nav>
        <nav className="rich-footer-col" aria-label="Legal">
          <h3>Legal</h3>
          <button type="button" onClick={onPrivacy}>Privacy Policy</button>
          <button type="button" onClick={onTerms}>Terms of Service</button>
        </nav>
      </div>
      <div className="rich-footer-bottom">
        <p>
          © StudyQue · Learn better. Grow faster. — Developed by:{" "}
          <strong>M. Talha</strong>
        </p>
      </div>
    </footer>
  );
}

function ExampleCard() {
  const [tab, setTab] = useState("Summary");
  const [flipped, setFlipped] = useState(false);
  return (
    <div className="lp-preview">
      <div className="lp-window">
        <div className="lp-file">📄 Example: Biology lecture</div>
        <div className="lp-tabs">
          {["Summary", "Quiz", "Flashcards"].map((name) => (
            <button type="button" key={name} aria-pressed={tab === name} onClick={() => { setTab(name); setFlipped(false); }}>
              {name}
            </button>
          ))}
        </div>
        <h4>Photosynthesis</h4>
        {tab === "Summary" && (
          <ul className="lp-keypoints">
            <li>Chlorophyll in the chloroplasts absorbs sunlight — mostly blue and red — and reflects green, which is why leaves look green.</li>
            <li>It runs in two stages: the light reactions split water and release oxygen; the Calvin cycle fixes carbon dioxide into glucose.</li>
            <li>The rate depends on light, carbon dioxide, temperature and water.</li>
          </ul>
        )}
        {tab === "Quiz" && (
          <div className="lp-question">
            <small>Quick check</small>
            <strong>Where does photosynthesis happen?</strong>
            <span className="lp-right">Chloroplast ✓</span>
            <span>Mitochondrion</span>
            <span>Nucleus</span>
          </div>
        )}
        {tab === "Flashcards" && (
          <button type="button" className="lp-flash" onClick={() => setFlipped(!flipped)}>
            {flipped ? "Chlorophyll" : "Which pigment absorbs light?"}
            <small>{flipped ? "Click to see the question" : "Click to see the answer"}</small>
          </button>
        )}
        <div className="lp-window-foot">
          <span>Photosynthesis</span>
          <span className="lp-window-mode">{tab}</span>
        </div>
      </div>
    </div>
  );
}

const FAQ_ITEMS = [
  ["What is StudyQue?", "StudyQue turns your lectures and notes into study material — summaries, quizzes, flashcards, mind maps and practice tests — so you can revise faster."],
  ["Is StudyQue free?", "Yes. StudyQue is free to use, with daily limits on the Free plan (5 AI generations and 20 transcription minutes a day). A Pro plan with higher limits is coming soon."],
  ["How does it turn my lecture into study material?", "Paste your notes, upload a file, or transcribe a recording. Pick a tool — Summary, Quiz, Flashcards, Mind Map or Test — and the AI builds it from your material in about a minute."],
  ["What can I upload?", "You can paste text, upload PDF, DOCX, PPTX or image files, or transcribe an audio or video lecture."],
  ["What happens to my uploads?", "Your files and generated results are saved to your own account only. Nothing is public unless you share it with a link, and you can delete saved results any time."],
  ["Which languages are supported?", "Summaries and explanations work in English, Urdu and Arabic."],
  ["How long can a lecture recording be?", "Lecture transcription supports files up to 100 MB, and long recordings are split automatically."],
  ["Can I delete my account and my data?", "Yes. Go to Settings and choose Delete account — it removes your account and your saved study content."],
];

// Round 107: testimonials, welcome page ONLY. These three quotes are
// drafts written by Muse at Muhammad's request — replace them with
// real words from real users as soon as he has them.
const TESTIMONIALS = [
  ["I used to spend a whole evening turning one lecture into notes. Now I get a summary and flashcards in a minute and actually revise.", "Ahmed", "MBBS student"],
  ["The quiz mode is what got me through finals. It asks the kind of questions our teachers ask.", "Bilal", "Computer Science student"],
  ["I record my lectures, upload them, and get clean notes in English and Urdu. It just works.", "Hamza", "A-levels student"],
];

// Round 100: headings in generated text render bold. The backend tells
// the model to use clear headings but forbids Markdown symbols (#, **),
// so a heading arrives as a plain short line. A line counts as a heading
// when it is short, carries no sentence-ending punctuation, is not a
// bullet or numbered item, and more content follows it. Used by the main
// result view, the shared-result viewer and chat messages so headings
// Round 103: one place that maps a generation mode to its display
// title. The result header used to fall through to "Quiz" for every
// mode that wasn't summary/explain/ai-detector, so a Mind Map
// generation showed "Quiz" in the corner. Every surface that names
// the result (header, share title, shared PDF metadata) uses this.
function resultTitleForMode(mode) {
  if (mode === "ai-detector") return "Plagiarism Checker";
  if (mode === "summary") return "Summary";
  if (mode === "explain") return "Explanation";
  if (mode === "quiz") return "Quiz";
  if (mode === "flashcards") return "Flashcards";
  if (mode === "test") return "Test Concepts";
  if (mode === "mindmap") return "Mind Map";
  if (mode === "notes") return "Study Notes";
  return "Quiz";
}

// look the same everywhere.
function isResultHeadingLine(line, hasFollowingContent) {
  const text = line.trim();
  if (!text || !hasFollowingContent) return false;
  if (/^[•\-*]/.test(text) || /^\d+[.)]/.test(text)) return false;
  if (/[.!?۔؟]$/.test(text)) return false;
  if (text.length > 60) return false;
  if (text.split(/\s+/).length > 7) return false;
  return true;
}

function renderResultLines(text) {
  const lines = (text || "").split("\n");
  return lines.map((line, index) => {
    const hasFollowingContent = lines
      .slice(index + 1)
      .some((later) => later.trim() !== "");
    const heading = isResultHeadingLine(line, hasFollowingContent);
    return (
      <p key={index}>
        {heading ? <strong>{line}</strong> : line || "\u00A0"}
      </p>
    );
  });
}

function WelcomePage({ onLogin, onSignup, onPrivacy, onTerms, onFeedback, onPlans, onAbout, theme, onToggleTheme }) {
  const [featureDetail, setFeatureDetail] = useState(null);
  // Round 99: FAQ accordion — index of the one open question (null = none).
  const [openFaq, setOpenFaq] = useState(null);
  // Round 107: newsletter signup (public — no sign-in needed).
  const [newsletterEmail, setNewsletterEmail] = useState("");
  const [newsletterStatus, setNewsletterStatus] = useState("idle"); // idle | sending | done
  const [newsletterError, setNewsletterError] = useState("");
  const handleNewsletterSubmit = async (event) => {
    event.preventDefault();
    const email = newsletterEmail.trim().toLowerCase();
    if (!/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(email)) {
      setNewsletterError("Enter a valid email address.");
      return;
    }
    setNewsletterStatus("sending");
    setNewsletterError("");
    try {
      // Raw fetch, not apiRequest: apiRequest maps every 429 to the
      // free-plan quota message, which would be wrong for a signup cap.
      const response = await fetch(`${API_BASE_URL}/api/newsletter`, {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ email }),
      });
      const data = await response.json().catch(() => ({}));
      if (!response.ok || data.success === false) {
        throw new Error(data.error || `Request failed (${response.status}).`);
      }
      setNewsletterStatus("done");
    } catch (error) {
      setNewsletterStatus("idle");
      setNewsletterError(error?.message || "Could not subscribe. Try again later.");
    }
  };
  // Round 92: staggered reveal — IntersectionObserver adds .in-view
  // as welcome sections/cards enter the viewport. The .sf-reveal-on
  // class gates the hidden initial state in CSS, so content stays
  // fully visible if JS/IO is unavailable; reduced-motion users skip
  // the observer and the CSS guard keeps everything visible.
  useEffect(() => {
    if (
      typeof window === "undefined" ||
      !("IntersectionObserver" in window) ||
      (window.matchMedia &&
        window.matchMedia("(prefers-reduced-motion: reduce)").matches)
    ) {
      return undefined;
    }
    document.documentElement.classList.add("sf-reveal-on");
    const root = document.querySelector(".lp");
    if (!root) return undefined;
    const els = root.querySelectorAll(
      ".lp-copy, .lp-preview, .lp-section, .feature-grid > div, .lp-steps li"
    );
    const io = new IntersectionObserver(
      (entries) => {
        entries.forEach((entry) => {
          if (entry.isIntersecting) {
            entry.target.classList.add("in-view");
            io.unobserve(entry.target);
          }
        });
      },
      { threshold: 0.12, rootMargin: "0px 0px -8% 0px" }
    );
    els.forEach((el) => io.observe(el));
    // Safety net: never leave content hidden if observation stalls.
    const t = setTimeout(
      () => els.forEach((el) => el.classList.add("in-view")),
      5000
    );
    return () => {
      io.disconnect();
      clearTimeout(t);
    };
  }, []);
  return (
    <div className="auth-shell">
      <nav className="public-navbar">
        <BrandMark />
        <div className="public-nav-actions">
          <button type="button" className="nav-link-button" onClick={onPlans}>
            Pricing
          </button>
          <button
            type="button"
            className="nav-link-button"
            onClick={() =>
              document.getElementById("features")?.scrollIntoView({ behavior: "smooth" })
            }
          >
            Features
          </button>
          <button type="button" className="nav-link-button" onClick={onLogin}>
            Login
          </button>
          <button type="button" className="nav-signup-button" onClick={onSignup}>
            Sign Up
          </button>
          <ThemeToggle theme={theme} onToggle={onToggleTheme} />
        </div>
      </nav>

      <main className="lp">
        <section className="lp-hero">
          <div className="lp-badge">✦ StudyQue AI Learning</div>
          <div className="lp-hero-grid">
          <div className="lp-copy">
            <h1>
              Study smarter,<br />
              <span>understand faster.</span>
            </h1>
            <p>
              StudyQue turns your notes, documents and images into summaries,
              explanations, quizzes, flashcards and an interactive study assistant.
            </p>
            <div className="lp-actions">
              <button type="button" className="lp-primary" onClick={onSignup}>
                Sign Up
              </button>
              <button type="button" className="lp-secondary" onClick={onLogin}>
                I already have an account
              </button>
            <button type="button" className="download-apk">
              <svg
                xmlns="http://w3.org"
                viewBox="0 0 24 24"
                height="24px"
                width="24px"
                fill="#ffffff"
                stroke="#ffffff"
                strokeWidth="1.2"
              >
                <path d="M12,16L7,11L8.4,9.55l2.6,2.6V4h2v8.15l2.6-2.6L17,11l-5,5ZM6,20q-0.82,0-1.41-0.59T4,18V15H6v3H18V15h2v3q0,0.82-0.59,1.41T18,20H6Z" />
              </svg>
              <a href="https://drive.google.com/file/d/1qo3fmN5Q5lNlrwNZDYPFpqBLkTdGUjRR/view?usp=sharing" target="_blank" rel="noopener noreferrer"> Android .APK</a>
            </button>
            </div>
            <ul className="lp-points">
              <li>English, Urdu and Arabic summaries</li>
              <li>PDF, Word, slides and images</li>
              <li>Lecture audio and video</li>
            </ul>
          </div>

          <ExampleCard />
          </div>
          <ul className="lp-stats" aria-label="StudyQue at a glance">
            <li><strong>13</strong><span>study tools</span></li>
            <li><strong>3</strong><span>languages</span></li>
            <li><strong>6</strong><span>file types</span></li>
            <li><strong>5</strong><span>free AI calls a day</span></li>
          </ul>
        </section>

        <section className="lp-section">
          <h2>How it works</h2>
          <ol className="lp-steps">
            <li><b>Add your material</b><span>Paste text, upload a document or image, or transcribe a lecture.</span></li>
            <li><b>Pick a study tool</b><span>Get a summary, explanation, quiz, flashcards or mind map.</span></li>
            <li><b>Review and test yourself</b><span>Practise, ask questions and return to it from your history.</span></li>
          </ol>
        </section>

        <section className="lp-section">
          <h2>Everything you need to study</h2>
          <p className="lp-sub">Select a card to see what it does.</p>
          <div className="feature-grid" id="features">
            {FEATURE_DETAILS.map((feature) => (
              <div
                key={feature.title}
                role="button"
                tabIndex={0}
                aria-label={`${feature.title} — ${feature.tagline}`}
                onClick={() => setFeatureDetail(feature)}
                onKeyDown={(event) => {
                  if (event.key === "Enter" || event.key === " ") {
                    event.preventDefault();
                    setFeatureDetail(feature);
                  }
                }}
              >
                <span>
                  {feature.icon === "__agent__" ? (
                    <img className="feature-agent-icon" src={AGENT_ICON_DATA_URI} alt="StudyQue" />
                  ) : (
                    feature.icon
                  )}
                </span>
                <strong>{feature.title}</strong>
                <small>{feature.tagline}</small>
              </div>
            ))}
          </div>
        </section>

        {/* Round 107: testimonials — welcome page ONLY. */}
        <section className="lp-section lp-testimonials">
          <h2>What students say</h2>
          <div className="lp-testimonials-grid">
            {TESTIMONIALS.map(([quote, name, role]) => (
              <figure key={name}>
                <div className="lp-testimonial-stars" aria-label="5 out of 5 stars">★★★★★</div>
                <blockquote>“{quote}”</blockquote>
                <figcaption>
                  <span className="lp-testimonial-avatar" aria-hidden="true">{name[0]}</span>
                  <span className="lp-testimonial-who">
                    <strong>{name}</strong>
                    <span>{role}</span>
                  </span>
                </figcaption>
              </figure>
            ))}
          </div>
        </section>

        <section className="lp-section lp-faq">
          <h2>Questions and answers</h2>
          {FAQ_ITEMS.map(([question, answer], index) => (
            <details key={question} open={openFaq === index}>
              <summary
                onClick={(event) => {
                  // Round 99: one open question at a time — stop the
                  // native toggle and drive it from state, so opening
                  // one closes the rest (tapping the open one closes it).
                  event.preventDefault();
                  setOpenFaq(openFaq === index ? null : index);
                }}
              >
                {question}
              </summary>
              <p>{answer}</p>
            </details>
          ))}
        </section>

        <section className="lp-cta" id="lp-cta">
          <h2>Ready for your next exam?</h2>
          <p>Bring your notes and start studying.</p>
          <button type="button" onClick={onSignup}>Create your account</button>
        </section>

        {/* Round 107: newsletter — study tips and StudyQue news, once in a while. */}
        <section className="lp-section lp-newsletter">
          <h2>Study tips, once in a while</h2>
          <p>Short, useful study tips and StudyQue news in your inbox. Unsubscribe anytime.</p>
          {newsletterStatus === "done" ? (
            <p className="lp-newsletter-done" role="status">You’re in — see you in your inbox.</p>
          ) : (
            <form className="lp-newsletter-form" noValidate onSubmit={handleNewsletterSubmit}>
              <input
                id="newsletter-email"
                type="email"
                autoComplete="email"
                aria-label="Email address"
                placeholder="you@example.com"
                value={newsletterEmail}
                onChange={(event) => setNewsletterEmail(event.target.value)}
                disabled={newsletterStatus === "sending"}
              />
              <button type="submit" disabled={newsletterStatus === "sending"}>
                {newsletterStatus === "sending" ? "Joining…" : "Subscribe"}
              </button>
            </form>
          )}
          {newsletterError && (
            <p className="lp-newsletter-error" role="alert">{newsletterError}</p>
          )}
        </section>
      </main>
      <RichFooter
        loggedIn={false}
        onTool={(tool) => {
          const feature = FEATURE_DETAILS.find((item) => item.title === tool.detailTitle);
          if (feature) setFeatureDetail(feature);
        }}
        onPricing={onPlans}
        onFeatures={() =>
          document.getElementById("features")?.scrollIntoView({ behavior: "smooth" })
        }
        onFeedback={onFeedback}
        onPrivacy={onPrivacy}
        onTerms={onTerms}
        onAbout={onAbout}
        onHistory={null}
      />
      <CookieConsent onPrivacy={onPrivacy} />
      {featureDetail && (
        <FeatureDetailModal feature={featureDetail} onClose={() => setFeatureDetail(null)} />
      )}
    </div>
  );
}

function AuthPage({ mode, onModeChange, onSubmit, onForgotPassword, loading, error, successMessage, form, setForm, onGoogleSignIn, googleLoading, onPrivacy, onTerms, theme, onToggleTheme }) {
  const isSignup = mode === "signup";
  const [showPassword, setShowPassword] = useState(false);
  const [showConfirmPassword, setShowConfirmPassword] = useState(false);

  return (
    <div className="auth-shell">
      <nav className="public-navbar">
        <BrandMark />
        <div className="public-nav-actions">
          <ThemeToggle theme={theme} onToggle={onToggleTheme} />
          <button
            type="button"
            className="nav-link-button"
            onClick={() => onModeChange("welcome")}
          >
            Back
          </button>
        </div>
      </nav>

      <main className="auth-page">
        <form className="auth-card" onSubmit={onSubmit}>
          <button type="button" className="auth-back-button" onClick={() => onModeChange("welcome")}>
            ← Back
          </button>
          <div className="auth-card-brand">
            <span>StudyQue</span>
          </div>

          <h1>{isSignup ? "Create your account" : "Welcome back"}</h1>
          <p>
            {isSignup
              ? "Start your personalized StudyQue experience."
              : "Log in to continue learning."}
          </p>

          {error && <div className="auth-error" role="alert">{error}</div>}
          {successMessage && (
            <div
              className="auth-success"
              role="status"
              style={{
                display: "flex",
                flexDirection: "column",
                gap: "6px",
                padding: "14px 16px",
                margin: "16px 0",
                borderRadius: "12px",
                border: "1px solid rgba(74, 222, 128, 0.4)",
                background: "rgba(34, 197, 94, 0.10)",
                color: "#86efac",
                fontSize: "14px",
                lineHeight: 1.6,
              }}
            >
              <strong>Account created successfully!</strong>
              <span>{successMessage}</span>
            </div>
          )}

          <button
            type="button"
            className="sf2-google-button"
            onClick={onGoogleSignIn}
            disabled={loading || googleLoading}
          >
            <svg className="sf2-google-g" width="22" height="22" viewBox="0 0 24 24" aria-hidden="true">
              <path fill="#4285F4" d="M23.49 12.27c0-.79-.07-1.54-.19-2.27H12v4.51h6.47c-.29 1.48-1.14 2.73-2.4 3.58v3h3.86c2.26-2.09 3.56-5.17 3.56-8.82z" />
              <path fill="#34A853" d="M12 24c3.24 0 5.95-1.08 7.93-2.91l-3.86-3c-1.08.72-2.45 1.16-4.07 1.16-3.13 0-5.78-2.11-6.73-4.96H1.29v3.09C3.26 21.3 7.31 24 12 24z" />
              <path fill="#FBBC05" d="M5.27 14.29c-.25-.72-.38-1.49-.38-2.29s.14-1.57.38-2.29V6.62H1.29C.47 8.24 0 10.06 0 12s.47 3.76 1.29 5.38l3.98-3.09z" />
              <path fill="#EA4335" d="M12 4.75c1.77 0 3.35.61 4.6 1.8l3.42-3.42C17.95 1.19 15.24 0 12 0 7.31 0 3.26 2.7 1.29 6.62l3.98 3.09C6.22 6.86 8.87 4.75 12 4.75z" />
            </svg>
            {googleLoading ? "Connecting to Google…" : "Continue with Google"}
          </button>

          <div className="sf2-auth-divider"><span>or continue with email</span></div>

          {isSignup && (
            <label>
              Full name
              <input
                type="text"
                value={form.name}
                onChange={(event) =>
                  setForm((previous) => ({
                    ...previous,
                    name: event.target.value,
                  }))
                }
                placeholder="Your full name"
                autoComplete="name"
                required
              />
            </label>
          )}

          <label>
            Email
            <input
              type="email"
              value={form.email}
              onChange={(event) =>
                setForm((previous) => ({
                  ...previous,
                  email: event.target.value,
                }))
              }
              placeholder="you@example.com"
              autoComplete="email"
              required
            />
          </label>

          <label>
            Password
            <div className="password-field-wrapper">
              <input
                type={showPassword ? "text" : "password"}
                value={form.password}
                onChange={(event) =>
                  setForm((previous) => ({
                    ...previous,
                    password: event.target.value,
                  }))
                }
                placeholder="your password"
                autoComplete={isSignup ? "new-password" : "current-password"}
                required
              />
              <button
                type="button"
                className="password-eye-button"
                onClick={() => setShowPassword((previous) => !previous)}
                aria-label={showPassword ? "Hide password" : "Show password"}
              >
                {showPassword ? (
                  <svg viewBox="0 0 24 24" aria-hidden="true">
                    <path d="M2 12s3.5-7 10-7 10 7 10 7-3.5 7-10 7S2 12 2 12Z" />
                    <circle cx="12" cy="12" r="3" />
                  </svg>
                ) : (
                  <svg viewBox="0 0 24 24" aria-hidden="true">
                    <path d="M3 3l18 18" />
                    <path d="M10.6 5.2A10.8 10.8 0 0 1 12 5c6.5 0 10 7 10 7a18.8 18.8 0 0 1-3.2 4.1" />
                    <path d="M6.2 6.3C3.7 8.1 2 12 2 12s3.5 7 10 7c1.7 0 3.2-.4 4.5-1" />
                    <path d="M9.9 9.9a3 3 0 0 0 4.2 4.2" />
                  </svg>
                )}
              </button>
            </div>
          </label>

          {isSignup && (
            <label>
              Confirm password
              <input
                type="password"
                value={form.confirmPassword}
                onChange={(event) =>
                  setForm((previous) => ({
                    ...previous,
                    confirmPassword: event.target.value,
                  }))
                }
                placeholder="Repeat your password"
                autoComplete="new-password"
                required
              />
            </label>
          )}

          {!isSignup && (
            <button
              type="button"
              className="forgot-password-button"
              onClick={onForgotPassword}
              disabled={loading}
            >
              Forgot password?
            </button>
          )}

          <button
            type="submit"
            className="primary-auth-button auth-submit"
            disabled={loading}
          >
            {loading
              ? "Please wait..."
              : isSignup
                ? "Create Account"
                : "Login"}
          </button>


          <p className="auth-switch">
            {isSignup
              ? "Already have an account?"
              : "Don't have an account?"}{" "}
            <button
              type="button"
              onClick={() => onModeChange(isSignup ? "login" : "signup")}
              disabled={loading}
            >
              {isSignup ? "Login" : "Sign up"}
            </button>
          </p>

          <p className="sf2-footer-links sf2-auth-footer-links">
            <button type="button" onClick={onPrivacy}>Privacy Policy</button>
            <span aria-hidden="true">·</span>
            <button type="button" onClick={onTerms}>Terms of Service</button>
          </p>
        </form>
      </main>
      <CookieConsent onPrivacy={onPrivacy} />
    </div>
  );
}

function FeedbackModal({ user, onClose }) {
  const [feedbackType, setFeedbackType] = useState("Suggestion");
  const [message, setMessage] = useState("");
  const [sending, setSending] = useState(false);
  const [status, setStatus] = useState({ type: "", message: "" });

  useEffect(() => {
    const handleKeyDown = (event) => {
      if (event.key === "Escape" && !sending) onClose();
    };
    window.addEventListener("keydown", handleKeyDown);
    return () => window.removeEventListener("keydown", handleKeyDown);
  }, [onClose, sending]);

  const handleSubmit = async (event) => {
    event.preventDefault();
    if (message.trim().length < 5) {
      setStatus({ type: "error", message: "Please write at least 5 characters." });
      return;
    }
    setSending(true);
    setStatus({ type: "", message: "" });
    try {
      await apiRequest("/api/feedback", {
        method: "POST",
        body: JSON.stringify({
          type: feedbackType,
          message: message.trim(),
          name: user?.displayName || "StudyQue user",
        }),
      });
      setStatus({ type: "success", message: "Thanks! Your feedback has been submitted." });
      setMessage("");
    } catch (error) {
      setStatus({ type: "error", message: error.message || "Could not submit feedback. Please try again." });
    } finally {
      setSending(false);
    }
  };

  return (
    <div className="feedback-overlay" role="presentation" onMouseDown={(event) => {
      if (event.target === event.currentTarget && !sending) onClose();
    }}>
      <section className="feedback-modal" role="dialog" aria-modal="true" aria-labelledby="feedback-title">
        <button className="feedback-close" type="button" onClick={onClose} disabled={sending} aria-label="Close feedback form">×</button>
        <div className="feedback-art" aria-hidden="true">
          <div className="feedback-art-orb feedback-art-orb-one" />
          <div className="feedback-art-orb feedback-art-orb-two" />
          <div className="feedback-icon">
            <img
              src="/favicon.svg"
              alt="StudyQue logo"
            />
          </div>
          <span className="feedback-art-caption">YOUR VOICE MATTERS</span>
        </div>
        <div className="feedback-content">
          <div className="feedback-eyebrow"><span /> HELP US GET BETTER</div>
          <h2 id="feedback-title">We’re listening<span>.</span></h2>
          <p className="feedback-subtitle">Have an idea, spotted a bug, or want to share a thought? Tell us about it.</p>
          <form onSubmit={handleSubmit} className="feedback-form">
            <label htmlFor="feedback-type">What’s on your mind?</label>
            <div className="feedback-type-grid">
              {["Suggestion", "Bug report", "General feedback"].map((type) => (
                <button key={type} type="button" className={`feedback-type-chip ${feedbackType === type ? "selected" : ""}`} onClick={() => setFeedbackType(type)} aria-pressed={feedbackType === type}>
                  {type === "Suggestion" ? "✧" : type === "Bug report" ? "⚑" : "♡"} <span>{type}</span>
                </button>
              ))}
            </div>
            <label htmlFor="feedback-message">Your feedback</label>
            <textarea id="feedback-message" value={message} onChange={(event) => setMessage(event.target.value)} placeholder="Share your thoughts with us..." maxLength={3000} rows={5} />
            <div className="feedback-field-footer"><span>{message.length}/3000</span></div>
            {status.message && <div className={`feedback-status ${status.type}`} role="status">{status.type === "success" ? "✓" : "!"} {status.message}</div>}
            <button className="feedback-submit" type="submit" disabled={sending}>
              <span>{sending ? "Submitting feedback…" : "Submit feedback"}</span>
            </button>
            <p className="feedback-privacy">🔒 Your feedback is sent privately to the StudyQue team.</p>
          </form>
        </div>
      </section>
    </div>
  );
}

// Quiz question counts: MCQs 1-20 (default 10), short-answer
// questions 0-10 (default 5). Empty or invalid input falls back
// to the default instead of crashing.
function clampQuizCount(value, fallback, min, max) {
  const parsed = parseInt(value, 10);
  if (Number.isNaN(parsed)) return fallback;
  return Math.max(min, Math.min(max, parsed));
}


// ------------------------------------------------------------
// WELCOME FEATURE DETAILS (Round 72, Task H) — each welcome
// feature card opens a small modal with a 4–5 line description.
// Descriptions state only what the app actually does.
// ------------------------------------------------------------
const FEATURE_DETAILS = [
{
    icon: "🎙️",
    title: "Lecture Transcribing",
    tagline: "Convert video/audio lectures to text",
    lines: [
      "Upload an audio or video lecture and get a written transcript.",
      "Long recordings are split automatically so nothing is cut off.",
      "Transcripts are saved in your history and can be summarised or quizzed.",
      "Supports long lectures up to 100 MB.",
    ],
  },
{
    icon: "📝",
    title: "Summaries",
    tagline: "Key ideas from your material",
    lines: [
      "Upload a lecture, PDF or notes and get a clear summary of the key ideas in minutes.",
      "The summary keeps the important points and drops the filler.",
      "Copy it, download it as a PDF, or share it with a link.",
      "Works in English, Urdu and Arabic.",
    ],
  },
{
    icon: "💡",
    title: "Explanation",
    tagline: "Understand difficult concepts",
    lines: [
      "Stuck on a difficult concept? Ask for a simple explanation in plain language.",
      "The explainer breaks hard ideas into small, clear steps with examples.",
      "Great for revision the night before an exam.",
      "Works in English, Urdu and Arabic.",
    ],
  },
{
    icon: "🗺️",
    title: "Mind Map",
    tagline: "See your lecture as a concept map",
    lines: [
      "AI builds a concept tree from your material — main ideas branching into smaller ones.",
      "Expand or collapse any node to focus on one branch at a time.",
      "Zoom and pan around a big map, or fit the whole tree on screen.",
      "Download the full map as a PNG, fully expanded, to keep or share.",
    ],
  },
{
    icon: "📚",
    title: "Flashcards",
    tagline: "Active recall made easy",
    lines: [
      "Generate flashcards from your lectures for active recall.",
      "Flip through cards and test yourself, then focus on the ones you keep missing.",
      "Sets are saved in your history so you can review them anytime.",
      "The fastest way to memorise definitions and facts.",
    ],
  },
{
    icon: "🧠",
    title: "Quizzes",
    tagline: "Generate quizzes from material",
    lines: [
      "Turn any material into a quiz with multiple-choice and short-answer questions.",
      "Choose how many questions you want — from 1 to 20 multiple-choice questions.",
      "Instant answers show you what you got wrong.",
      "Your score is tracked on your dashboard.",
    ],
  },
{
    icon: "⏱️",
    title: "Test Concepts",
    tagline: "Test your concepts from content",
    lines: [
      "Take a timed multiple-choice test built from your material.",
      "Questions come with four options and instant marking.",
      "Your score and completed tests are tracked on the dashboard.",
      "A quick way to check if you are exam-ready.",
    ],
  },
{
    icon: "__agent__",
    title: "AI Chat",
    tagline: "Ask questions about your material",
    lines: [
      "Chat with your own material — ask questions and get answers drawn from your lectures.",
      "The chat remembers the document you uploaded, so answers stay on topic.",
      "Use it to clarify doubts while you study.",
      "Your chats are private to your account.",
    ],
  },
  {
    icon: "📅",
    title: "Study Planner",
    tagline: "Plan your exam prep day by day",
    lines: [
      "Pick an exam date and your topics, and it builds a day-by-day study schedule.",
      "The last two study days are kept for revision.",
      "Tick days off as you study and watch your progress bar fill up.",
      "Plans are saved to your account, so they are there on any device.",
    ],
  },
{
    icon: "🛡️",
    title: "Plagiarism Checker",
    tagline: "Check if text was written by AI or a human",
    lines: [
      "Paste text or upload a PDF or Word document to check it.",
      "Statistical signals — sentence patterns, vocabulary and phrasing — score how likely it is AI-written.",
      "You get a percentage, a verdict, and the reasons behind the score.",
      "2 free checks per day.",
    ],
  },
{
    icon: "⇆",
    title: "Convert files",
    tagline: "Convert files to other formats",
    lines: [
      "Convert files between formats — PDF to Word, Word to PDF, images to PDF, and PDF to images.",
      "Everything happens right in your browser — nothing is uploaded for conversion.",
      "PDF to Word keeps the text editable, and scanned pages are read with OCR.",
      "PDF to Image saves every page as a PNG, packed into one ZIP file.",
      "Drag and drop works too.",
    ],
  },
{
    icon: "🔗",
    title: "Share Content",
    tagline: "Share content with others",
    lines: [
      "Share any summary or result with a public link — no sign-in needed to view it.",
      "Shared pages can be downloaded as a PDF.",
      "Perfect for sending notes to classmates.",
      "Nothing is public unless you share it.",
    ],
  },
{
    icon: "🗂️",
    title: "Content History",
    tagline: "View content from history",
    lines: [
      "Everything you generate is kept in your Content History.",
      "Reopen any summary, quiz, flashcard set, test or mind map with one tap.",
      "Saved items stay on your account across devices.",
      "Delete anything you no longer need.",
    ],
  },
];

function FeatureDetailModal({ feature, onClose }) {
  useEffect(() => {
    const handleKeyDown = (event) => {
      if (event.key === "Escape") onClose();
    };
    window.addEventListener("keydown", handleKeyDown);
    return () => window.removeEventListener("keydown", handleKeyDown);
  }, [onClose]);

  if (!feature) return null;
  return (
    <div className="feature-modal-overlay" role="presentation" onMouseDown={(event) => {
      if (event.target === event.currentTarget) onClose();
    }}>
      <section className="feature-modal" role="dialog" aria-modal="true" aria-labelledby="feature-modal-title">
        <button className="feature-modal-close" type="button" onClick={onClose} aria-label="Close feature details">×</button>
        <div className="feature-modal-head">
          <span className="feature-modal-icon">
            {feature.icon === "__agent__" ? (
              <img className="feature-agent-icon" src={AGENT_ICON_DATA_URI} alt="StudyQue" />
            ) : (
              feature.icon
            )}
          </span>
          <div>
            <h2 id="feature-modal-title">{feature.title}</h2>
            <small>{feature.tagline}</small>
          </div>
        </div>
        <div className="feature-modal-lines">
          {feature.lines.map((line, index) => (
            <p key={index}>{line}</p>
          ))}
        </div>
      </section>
    </div>
  );
}

function QuizOptionsModal({ mcqValue, shortValue, onMcqChange, onShortChange, onClose, onGenerate }) {
  useEffect(() => {
    const handleKeyDown = (event) => {
      if (event.key === "Escape") onClose();
    };
    window.addEventListener("keydown", handleKeyDown);
    return () => window.removeEventListener("keydown", handleKeyDown);
  }, [onClose]);

  return (
    <div className="quiz-options-overlay" role="presentation" onMouseDown={(event) => {
      if (event.target === event.currentTarget) onClose();
    }}>
      <section className="quiz-options-modal" role="dialog" aria-modal="true" aria-labelledby="quiz-options-title">
        <button className="quiz-options-close" type="button" onClick={onClose} aria-label="Close quiz options">×</button>
        <h2 id="quiz-options-title">How many questions?</h2>
        <p className="quiz-options-subtitle">Choose how many questions your quiz should have.</p>
        <div className="quiz-options-fields">
          <div className="quiz-options-field">
            <div className="quiz-options-field-text">
              <label htmlFor="quiz-mcq-count">Multiple-choice questions</label>
              <span>1 to 20 questions</span>
            </div>
            <input id="quiz-mcq-count" type="number" min="1" max="20" inputMode="numeric" value={mcqValue} onChange={(event) => onMcqChange(event.target.value)} />
          </div>
          <div className="quiz-options-field">
            <div className="quiz-options-field-text">
              <label htmlFor="quiz-short-count">Short-answer questions</label>
              <span>0 to 10 questions</span>
            </div>
            <input id="quiz-short-count" type="number" min="0" max="10" inputMode="numeric" value={shortValue} onChange={(event) => onShortChange(event.target.value)} />
          </div>
        </div>
        <div className="quiz-options-actions">
          <button type="button" className="quiz-options-cancel" onClick={onClose}>Cancel</button>
          <button type="button" className="quiz-options-generate" onClick={() => onGenerate(clampQuizCount(mcqValue, 10, 1, 20), clampQuizCount(shortValue, 5, 0, 10))}>✨ Generate Quiz</button>
        </div>
      </section>
    </div>
  );
}

function CookieConsent({ onPrivacy }) {
  const [showCookieBar, setShowCookieBar] = useState(false);

  useEffect(() => {
    const consent = localStorage.getItem("studyflow_cookie_consent");

    if (!consent) {
      setShowCookieBar(true);
    }
  }, []);

  const handleConsent = (choice) => {
    localStorage.setItem(
      "studyflow_cookie_consent",
      JSON.stringify({
        choice,
        timestamp: new Date().toISOString(),
      })
    );

    setShowCookieBar(false);
  };

  if (!showCookieBar) {
    return null;
  }

  return (
    <div
      className="cookie-consent-bar"
      role="dialog"
      aria-label="Cookie consent"
    >
      <div className="cookie-consent-content">
        <span className="cookie-consent-icon">🍪</span>

        <p className="cookie-consent-text">
          We use cookies to improve your StudyQue experience.{" "}
          {onPrivacy && (
            <button type="button" className="sf2-cookie-policy-link" onClick={onPrivacy}>
              Read our Privacy Policy
            </button>
          )}
        </p>

        <div className="cookie-consent-actions">
          <button
            type="button"
            className="cookie-decline-button"
            onClick={() => handleConsent("declined")}
          >
            Decline
          </button>

          <button
            type="button"
            className="cookie-accept-button"
            onClick={() => handleConsent("accepted")}
          >
            Accept
          </button>
        </div>
      </div>
    </div>
  );
}

// ========================================================
// MOTIVATIONAL QUOTES
// ========================================================

const motivationalQuotes = [
  "Believe in yourself and all that you are.",
  "Small steps every day lead to big achievements.",
  "Your future is created by what you do today.",
  "Every expert was once a beginner.",
  "Dream big, work hard, stay focused.",
  "Progress, not perfection.",
  "Great things never come from comfort zones.",
  "Your only limit is your mind.",
  "Success starts with the decision to try.",
  "Stay patient. Trust your journey.",
  "Don't stop until you're proud.",
  "Learn something new every single day.",
  "Difficult roads often lead to beautiful destinations.",
  "You are capable of more than you imagine.",
  "Make today count.",
  "Consistency turns effort into achievement.",
  "Every day is another chance to grow.",
  "The secret of getting ahead is getting started.",
  "Focus on your goals, not your obstacles.",
  "One day or day one. You decide.",
  "Your dreams deserve your dedication.",
  "Education is an investment in yourself.",
  "The more you learn, the more you grow.",
  "Every page you read brings a new opportunity.",
  "Knowledge gives you the power to shape your future.",
  "Your effort today becomes your strength tomorrow.",
  "Don't compare your chapter one to someone else's chapter twenty.",
  "Be stronger than your excuses.",
  "Great achievements begin with ordinary efforts.",
  "Believe you can, and you're halfway there.",
  "Turn your challenges into opportunities.",
  "A little progress each day adds up to big results.",
  "Your mindset determines your direction.",
  "Stay curious. Keep learning. Keep growing.",
  "The best investment you can make is in yourself.",
  "You don't have to be perfect to make progress.",
  "Discipline will take you where motivation cannot.",
  "Start where you are. Use what you have. Do what you can.",
  "The journey of learning never truly ends.",
  "Mistakes are proof that you are trying.",
  "Every challenge is a chance to become better.",
  "Success is built one habit at a time.",
  "Be proud of how far you've come.",
  "Your hard work will create your opportunities.",
  "Don't fear failure; learn from it.",
  "A focused mind can achieve remarkable things.",
  "Keep going, even when progress feels slow.",
  "Your potential grows every time you try.",
  "Choose growth over comfort.",
  "You are writing the story of your future.",
  "Small wins create lasting confidence.",
  "Make learning a habit, not a task.",
  "Your determination is more powerful than your doubts.",
  "Every sunrise brings a fresh opportunity.",
  "Success begins with showing up.",
  "Work quietly and let your progress speak.",
  "Be consistent, even when no one is watching.",
  "You are one decision away from a new beginning.",
  "The best time to start is now.",
  "Let your goals be bigger than your fears.",
  "Great minds are built through continuous learning.",
  "Your future self will thank you for today's effort.",
  "Turn your curiosity into knowledge.",
  "Don't wait for inspiration; create momentum.",
  "Every difficult lesson makes you wiser.",
  "Stay focused on what you can control.",
  "You can do hard things.",
  "Keep planting seeds. Your time to bloom will come.",
  "Your ambition needs action to become reality.",
  "The difference is often persistence.",
  "Give yourself credit for trying again.",
  "Learn from yesterday, act today, prepare for tomorrow.",
  "A positive attitude creates new possibilities.",
  "The effort you make today matters.",
  "Be a student of life, always.",
  "You grow every time you step beyond your limits.",
  "Let your progress inspire you.",
  "Big goals are achieved through small daily actions.",
  "You don't need to know everything to begin.",
  "Every problem has something to teach you.",
  "Stay humble, keep learning, and aim high.",
  "Your focus is your superpower.",
  "Replace 'I can't' with 'I'll learn how.'",
  "Confidence comes from keeping promises to yourself.",
  "Make your setbacks your setup for a comeback.",
  "Your dedication can turn potential into achievement.",
  "A meaningful future starts with intentional choices.",
  "The more effort you invest, the more you discover.",
  "Be patient with yourself; growth takes time.",
  "Keep your goals clear and your actions consistent.",
  "Today's struggle can become tomorrow's strength.",
  "You are allowed to grow at your own pace.",
  "Never underestimate the power of a fresh start.",
  "Be brave enough to begin and persistent enough to continue.",
  "Your best competition is who you were yesterday.",
  "Knowledge opens doors that effort helps you walk through.",
  "Success grows where preparation meets opportunity.",
  "Keep moving forward; every step matters.",
  "Make yourself proud, one day at a time."
];

function pickMotivationalQuote(previousQuote = "") {
  const availableQuotes = motivationalQuotes.filter(
    (quote) => quote !== previousQuote
  );
  const quotes = availableQuotes.length ? availableQuotes : motivationalQuotes;
  return quotes[Math.floor(Math.random() * quotes.length)];
}

// ========================================================
// THEME TOGGLE (light / dark mode)
// Sun icon when the app is dark (tap to go light), moon icon
// when the app is light (tap to go dark). Inlined SVGs, no emoji.
// ========================================================

function ThemeToggle({ theme, onToggle, className = "theme-toggle-button", label }) {
  const isDark = theme === "dark";
  return (
    <button
      type="button"
      className={className}
      onClick={onToggle}
      aria-label={isDark ? "Switch to light mode" : "Switch to dark mode"}
      title={isDark ? "Switch to light mode" : "Switch to dark mode"}
    >
      {isDark ? (
        <svg viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2" strokeLinecap="round" strokeLinejoin="round" aria-hidden="true">
          <circle cx="12" cy="12" r="4" />
          <path d="M12 2v2" />
          <path d="M12 20v2" />
          <path d="m4.93 4.93 1.41 1.41" />
          <path d="m17.66 17.66 1.41 1.41" />
          <path d="M2 12h2" />
          <path d="M20 12h2" />
          <path d="m6.34 17.66-1.41 1.41" />
          <path d="m19.07 4.93-1.41 1.41" />
        </svg>
      ) : (
        <svg viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2" strokeLinecap="round" strokeLinejoin="round" aria-hidden="true">
          <path d="M12 3a6 6 0 0 0 9 9 9 9 0 1 1-9-9Z" />
        </svg>
      )}
      {label ? <span>{label}</span> : null}
    </button>
  );
}

// ========================================================
// APP
// ========================================================

// ROUND 96: counts a numeric stat value up from 0 on mount (700ms
// ease-out). Non-numbers (e.g. the rank emoji) render as-is, and
// reduced-motion users get the final value immediately.
function AnimatedNumber({ value }) {
  const [n, setN] = useState(0);
  useEffect(() => {
    if (typeof value !== "number") return undefined;
    if (typeof window !== "undefined" && window.matchMedia && window.matchMedia("(prefers-reduced-motion: reduce)").matches) {
      setN(value);
      return undefined;
    }
    let raf = 0;
    const start = performance.now();
    const dur = 700;
    const tick = (t) => {
      const p = Math.min(1, (t - start) / dur);
      setN(Math.round(value * (1 - Math.pow(1 - p, 3))));
      if (p < 1) raf = requestAnimationFrame(tick);
    };
    raf = requestAnimationFrame(tick);
    return () => cancelAnimationFrame(raf);
  }, [value]);
  return <>{typeof value === "number" ? n : value}</>;
}

function App() {
  // ========================================================
  // FIREBASE AUTHENTICATION
  // ========================================================

  const [authChecked, setAuthChecked] = useState(false);
  const [hadSignedInSession] = useState(() => {
    try {
      return localStorage.getItem("studyque_signed_in_hint") === "1";
    } catch {
      return false;
    }
  });
  const [user, setUser] = useState(null);
  const [motivationalQuote, setMotivationalQuote] = useState("");
  const previousQuoteRef = useRef("");
  // Public pages (?page=privacy / ?page=terms) are real entry points so
  // they can be linked from the footer, the cookie bar, and the sitemap.
  // Round 100: an unknown path is a branded 404, not Vercel's bare page —
  // the vercel.json rewrite serves the app for any path, and the app
  // shows this view when the path is not a real entry point.
  const [authView, setAuthView] = useState(() => {
    try {
      const path = window.location.pathname;
      if (path !== "/" && path !== "/index.html") return "notfound";
      const page = new URLSearchParams(window.location.search).get("page");
      return page === "privacy" || page === "terms" || page === "plans" || page === "about" ? page : "welcome";
    } catch {
      return "welcome";
    }
  });
  // In-app view for a signed-in user: "app" (workspace) or a Phase 2 page.
  const [appView, setAppView] = useState("app");
  // Light / dark mode: saved choice in localStorage ("sf-theme"),
  // otherwise the OS setting. Applied to <html data-theme> so the
  // CSS can scope dark overrides; index.html sets the same value
  // before first paint to avoid a white flash on reload.
  const [theme, setTheme] = useState(() => {
    try {
      const saved = localStorage.getItem("sf-theme");
      if (saved === "light" || saved === "dark") return saved;
    } catch (e) {}
    return typeof window !== "undefined" &&
      window.matchMedia &&
      window.matchMedia("(prefers-color-scheme: dark)").matches
      ? "dark"
      : "light";
  });
  useEffect(() => {
    document.documentElement.setAttribute("data-theme", theme);
    try {
      localStorage.setItem("sf-theme", theme);
    } catch (e) {}
  }, [theme]);
  const toggleTheme = () =>
    setTheme((current) => (current === "dark" ? "light" : "dark"));
  // Plan from users/{uid}.plan; a missing field means "free".
  const [userPlan, setUserPlan] = useState("free");
  const [showOnboarding, setShowOnboarding] = useState(false);
  const [quotaNotice, setQuotaNotice] = useState(false);
  const [oralUnsupported, setOralUnsupported] = useState(false);
  const [googleLoading, setGoogleLoading] = useState(false);
  const [authLoading, setAuthLoading] = useState(false);
  const [authError, setAuthError] = useState("");
  const [authSuccess, setAuthSuccess] = useState("");
  const [authForm, setAuthForm] = useState({
    name: "",
    email: "",
    password: "",
    confirmPassword: "",
  });

  // ========================================================
  // LOGGED-IN MOBILE NAVIGATION
  // ========================================================

  const [mobileMenuOpen, setMobileMenuOpen] = useState(false);
  const [gamesOpen, setGamesOpen] = useState(false);
  const [feedbackOpen, setFeedbackOpen] = useState(false);
  const [convertersMenuOpen, setConvertersMenuOpen] = useState(false);
  const appNavbarRef = useRef(null);
  const convertersRef = useRef(null);
  const [activeConverter, setActiveConverter] = useState("");
  const [converterFile, setConverterFile] = useState(null);
  const [converterDragging, setConverterDragging] = useState(false);
  const [converterBusy, setConverterBusy] = useState(false);
  const [converterMessage, setConverterMessage] = useState("");
  const [converterError, setConverterError] = useState("");
  const [converterResult, setConverterResult] = useState(null);
  const [converterDownloadName, setConverterDownloadName] = useState("");

  // ========================================================
  // DASHBOARD
  // ========================================================

  const [dashboardStats, setDashboardStats] = useState({
    totalMaterials: 0,
    studySessions: 0,
    completedQuizzes: 0,
    totalQuizScore: 0,
    averageQuizScore: 0,
    flashcardsCreated: 0,
  });

  const [dashboardLoading, setDashboardLoading] = useState(false);
  const [showDashboard, setShowDashboard] = useState(false);

  // Dashboard history
  const [dashboardHistoryType, setDashboardHistoryType] = useState(null);
  const [dashboardMaterialsHistory, setDashboardMaterialsHistory] = useState([]);
  const [dashboardFlashcardHistory, setDashboardFlashcardHistory] = useState([]);
  const [dashboardGeneratedHistory, setDashboardGeneratedHistory] = useState([]);
  const [openedFromHistory, setOpenedFromHistory] = useState(false);

  // ========================================================
  // GUESS THE WORD GAME
  // ========================================================

  const guessWordBank = [
    "apple", "planet", "school", "science", "computer", "student",
    "teacher", "library", "network", "database", "program", "project",
    "learning", "memory", "concept", "chapter", "subject", "language",
    "history", "physics", "biology", "formula", "process", "function",
    "variable", "internet", "keyboard", "software", "hardware", "storage",
    "academy", "classroom", "curriculum", "degree", "lecture", "notebook",
    "professor", "research", "scholar", "syllabus", "algorithm", "application",
    "browser", "cloud", "code", "developer", "interface", "monitor",
    "processor", "server", "analysis", "chemistry", "discovery", "element",
    "equation", "experiment", "galaxy", "hypothesis", "laboratory", "theory",
  ];

  const [guessWord, setGuessWord] = useState("");
  const [guessedLetters, setGuessedLetters] = useState([]);
  const [guessInput, setGuessInput] = useState("");
  const [guessTries, setGuessTries] = useState(0);
  const [guessGameStarted, setGuessGameStarted] = useState(false);
  const [guessGameStatus, setGuessGameStatus] = useState("idle");
  const [guessMessage, setGuessMessage] = useState("");

  // ========================================================
  // BALLOON LETTER GAME
  // ========================================================

  const [balloonTargetLetter, setBalloonTargetLetter] = useState("");
  const [balloons, setBalloons] = useState([]);
  const [balloonScore, setBalloonScore] = useState(0);
  const [balloonGameStarted, setBalloonGameStarted] = useState(false);
  const [balloonGameMessage, setBalloonGameMessage] = useState("");

  // Prevent the same quiz from being counted twice.
  const testSubmissionRecordedRef = useRef(false);

  // ========================================================
  // STUDY MATERIAL
  // ========================================================

  const [text, setText] = useState("");
  const [mode, setMode] = useState("summary");
  // Quiz question counts (defaults match the previous fixed quiz:
  // 10 MCQs, 5 short-answer questions). The picker opens when
  // Generate is pressed in Quiz mode.
  const [quizOptionsOpen, setQuizOptionsOpen] = useState(false);
  const [mcqCountInput, setMcqCountInput] = useState("10");
  const [shortCountInput, setShortCountInput] = useState("5");
  const [file, setFile] = useState(null);
  const [files, setFiles] = useState([]);
  const [isDraggingFiles, setIsDraggingFiles] = useState(false);
  const [isDraggingTranscription, setIsDraggingTranscription] = useState(false);

  const [materialReady, setMaterialReady] =
    useState(false);
  const [processedMaterialText, setProcessedMaterialText] = useState("");
  const getCurrentMaterialText = () => (processedMaterialText || text || "").trim();

  const [processing, setProcessing] =
    useState(false);
  // Ensures only the most recent file-analysis request can update the UI.
  const materialRequestIdRef = useRef(0);
  // Extracted text by file signature. Adding/removing files reuses this
  // instead of re-uploading and re-analysing the whole selection.
  const extractedFileTextCacheRef = useRef(new Map());

  const [generating, setGenerating] =
    useState(false);
  // Allows the active generation request to be cancelled when the final
  // selected source file is removed.
  const generationAbortControllerRef = useRef(null);

  const [result, setResult] = useState("");
  const [resultLanguage, setResultLanguage] =
    useState("");
  // Explicit-save state: generated results are NO LONGER auto-saved to
  // history. Each mode tracks whether the result currently on screen
  // has already been saved, so its Save button can flip to "Saved ✓"
  // and a second click can never write a duplicate entry.
  const [resultSaved, setResultSaved] = useState(false);
  // Synchronous in-flight guard per mode ("result" | "flashcards" |
  // "mindmap" | "test"). State updates are async, so a rapid
  // double-click could pass the `*Saved` check twice before the
  // re-render — the ref is set before the await and cleared after.
  const saveBusyRef = useRef({});
  const [sharedPublicData, setSharedPublicData] = useState(null);
  const [sharedPublicError, setSharedPublicError] = useState("");

  // Lecture transcription
  const [transcriptionFile, setTranscriptionFile] = useState(null);
  const [transcriptionLoading, setTranscriptionLoading] = useState(false);
  const [transcriptionText, setTranscriptionText] = useState("");
  const [transcriptionLanguage, setTranscriptionLanguage] = useState("");
  const [transcriptionError, setTranscriptionError] = useState("");
  const [transcriptionNotice, setTranscriptionNotice] = useState("");
  const [transcriptionProgress, setTranscriptionProgress] = useState("");
  // Language of the recording. "auto" lets the backend detect it, otherwise
  // the choice is forced so Urdu is never transcribed as Hindi, etc.
  const [transcriptionSourceLanguage, setTranscriptionSourceLanguage] = useState("auto");
  const transcriptionInputRef = useRef(null);

  // ========================================================
  // FLASHCARDS
  // ========================================================

  const [flashcards, setFlashcards] = useState([]);
  const [flashcardIndex, setFlashcardIndex] = useState(0);
  const [flashcardFlipped, setFlashcardFlipped] = useState(false);
  const [flashcardsLoading, setFlashcardsLoading] = useState(false);
  const [flashcardsSaved, setFlashcardsSaved] = useState(false);

  // Interactive mind map (concept tree) for the current material.
  const [mindmap, setMindmap] = useState(null);
  const [mindmapLoading, setMindmapLoading] = useState(false);
  const mindmapDownloadRef = useRef(null);
  const [mindmapDownloading, setMindmapDownloading] = useState(false);

  // ========================================================
  // TEST CONCEPTS
  // ========================================================

  const [testLoading, setTestLoading] = useState(false);
  const [testSaved, setTestSaved] = useState(false);

  // AI Detector (local only, no backend, no quota): the report
  // for the current document — AI likelihood + verdict + signals.
  // The report is NEVER auto-saved; see handleSaveAIDetection.
  // Daily limit (2 checks/day) is a localStorage counter; see
  // src/plagiarism.js (AI_DETECTOR_DAILY_LIMIT).
  const [aiDetectionReport, setAiDetectionReport] = useState(null);
  const [aiDetectionSaved, setAiDetectionSaved] = useState(false);
  const [aiDetectionChecking, setAiDetectionChecking] = useState(false);
  const [aiDetectionNotice, setAiDetectionNotice] = useState("");
  const [aiDetectionRemaining, setAiDetectionRemaining] = useState(() =>
    remainingAIDetectorChecks()
  );
  const [testQuestions, setTestQuestions] = useState([]);
  const [testAnswers, setTestAnswers] = useState({});
  const [testIndex, setTestIndex] = useState(0);
  const [testStarted, setTestStarted] = useState(false);
  const [testFinished, setTestFinished] = useState(false);
  const [testTimeLeft, setTestTimeLeft] = useState(0);
  const [testTotalSeconds, setTestTotalSeconds] = useState(0);
  const [testScore, setTestScore] = useState(0);

  // ========================================================
  // AI ORAL EXAM
  // ========================================================

  const [oralExam, setOralExam] = useState({
    active: false,
    sessionId: "",
    question: "",
    questionNumber: 0,
    totalQuestions: 0,
    language: "english",
    status: "idle",
    feedback: "",
    score: 0,
    listening: false,
    supported: true,
  });

  const oralRecognitionRef = useRef(null);
  const oralRecognitionActiveRef = useRef(false);

  // ========================================================
  // CHATBOT
  // ========================================================

  const [chatOpen, setChatOpen] =
    useState(false);

  const [chatQuestion, setChatQuestion] =
    useState("");

  const [chatMessages, setChatMessages] =
    useState([]);

  const [chatLoading, setChatLoading] =
    useState(false);

  // ========================================================
  // SPEECH
  // ========================================================

  const [isSpeaking, setIsSpeaking] =
    useState(false);

  // ========================================================
  // CAMERA
  // ========================================================

  const cameraInputRef = useRef(null);

  // ========================================================
  // CHAT SCROLL
  // ========================================================

  const chatMessagesRef = useRef(null);

  // ========================================================
  // GO TO TOP
  // ========================================================

  const [showGoUp, setShowGoUp] =
    useState(false);

  // Close the mobile navbar when the user taps anywhere outside it.
  // Also close the Converters dropdown when clicking outside its full area.
  useEffect(() => {
    const handleNavbarOutsidePointer = (event) => {
      const target = event.target;

      if (appNavbarRef.current && !appNavbarRef.current.contains(target)) {
        setMobileMenuOpen(false);
        setConvertersMenuOpen(false);
        return;
      }

      if (convertersRef.current && !convertersRef.current.contains(target)) {
        setConvertersMenuOpen(false);
      }
    };

    document.addEventListener("pointerdown", handleNavbarOutsidePointer);
    return () => {
      document.removeEventListener("pointerdown", handleNavbarOutsidePointer);
    };
  }, []);

  // ========================================================
  // FIREBASE SESSION LISTENER
  // ========================================================

  // ROUND 94 — the Firebase SDK loads lazily (see firebase.js), so the
  // session listener waits for it. While it loads, the "Loading StudyQue..."
  // screen stays up; if the SDK cannot load at all (offline), the welcome
  // page still renders instead of hanging on the loading screen.
  useEffect(() => {
    let unsubscribe = null;
    let cancelled = false;
    getFirebase()
      .then((fb) => {
        if (cancelled) return;
        unsubscribe = fb.onAuthStateChanged(fb.auth, (firebaseUser) => {
          setUser(firebaseUser);
          setAuthChecked(true);
          try {
            if (firebaseUser?.emailVerified) {
              localStorage.setItem("studyque_signed_in_hint", "1");
            } else {
              localStorage.removeItem("studyque_signed_in_hint");
            }
          } catch {}

          if (firebaseUser?.emailVerified) {
            const nextQuote = pickMotivationalQuote(previousQuoteRef.current);
            previousQuoteRef.current = nextQuote;
            setMotivationalQuote(nextQuote);
            setAuthView("app");
          } else if (firebaseUser) {
            // Do not grant app access until the email address is verified.
            setUser(null);
          }
        });
      })
      .catch(() => {
        // Firebase could not load — treat as signed out so the welcome
        // page renders instead of hanging on the loading screen.
        if (!cancelled) setAuthChecked(true);
      });

    return () => {
      cancelled = true;
      if (unsubscribe) unsubscribe();
    };
  }, []);

  // When the backend answers 429, show a banner pointing at Plans.
  useEffect(() => {
    const handleQuotaExceeded = () => setQuotaNotice(true);
    window.addEventListener("studyflow:quota-exceeded", handleQuotaExceeded);
    return () => window.removeEventListener("studyflow:quota-exceeded", handleQuotaExceeded);
  }, []);

  // Wake the backend in the background once a user is signed in, so the
  // first material/generation request does not pay the serverless cold
  // start. /api/test is public and does not consume quota.
  useEffect(() => {
    if (!user?.uid) return undefined;
    const timer = window.setTimeout(() => {
      fetch(`${API_BASE_URL}/api/test`, {
        cache: "no-store",
        credentials: "omit",
      }).catch(() => {});
    }, 250);
    return () => window.clearTimeout(timer);
  }, [user?.uid]);

  // First-run onboarding: show once per browser (localStorage flag).
  useEffect(() => {
    if (!user?.uid) return;
    try {
      if (!localStorage.getItem("studyflow_onboarding_seen")) {
        setShowOnboarding(true);
      }
    } catch {
      // Private-mode storage failure: onboarding simply won't show.
    }
  }, [user?.uid]);

  // Shared result links are readable without signing in (Firestore rules must
  // allow public reads of sharedResults documents).
  useEffect(() => {
    const shareId = new URLSearchParams(window.location.search).get("shared");
    if (!shareId) return;
    let cancelled = false;
    (async () => {
      const fb = await getFirebase();
      try {
        const snapshot = await fb.getDoc(fb.doc(fb.db, "sharedResults", shareId));
        if (!snapshot.exists()) throw new Error("This shared result link is invalid or has expired.");
        const shared = snapshot.data();
        if (!shared?.result) throw new Error("No result was found at this link.");
        if (cancelled) return;
        setSharedPublicData({ ...shared, id: shareId });
        setResult(shared.result);
        setMode(shared.mode || "summary");
        setResultLanguage(shared.language || "english");
      } catch (error) {
        if (!cancelled) setSharedPublicError(error.message || "Could not load this shared result.");
      }
    })();
    return () => { cancelled = true; };
  }, []);

  // ========================================================
  // LOAD CURRENT USER DASHBOARD
  // ========================================================

  useEffect(() => {
    if (!user?.uid) {
      setDashboardStats({
        totalMaterials: 0,
        studySessions: 0,
        completedQuizzes: 0,
        totalQuizScore: 0,
        averageQuizScore: 0,
        flashcardsCreated: 0,
      });
      setDashboardMaterialsHistory([]);
      setDashboardFlashcardHistory([]);
      setDashboardGeneratedHistory([]);
      setDashboardHistoryType(null);
      return;
    }

    let cancelled = false;

    const loadDashboardStats = async () => {
      const fb = await getFirebase();
      setDashboardLoading(true);

      try {
        const [
          snapshot,
          materialsSnapshot,
          flashcardsSnapshot,
          generatedHistorySnapshot,
        ] = await Promise.all([
          fb.getDoc(fb.doc(fb.db, "users", user.uid)),
          fb.getDocs(
            fb.collection(fb.db, "users", user.uid, "materialHistory")
          ),
          fb.getDocs(
            fb.collection(fb.db, "users", user.uid, "flashcardHistory")
          ),
          fb.getDocs(
            fb.collection(fb.db, "users", user.uid, "generatedHistory")
          ),
        ]);

        if (cancelled) return;

        const data = snapshot.exists()
          ? snapshot.data()
          : {};

        setUserPlan(getPlanId(data.plan));

        const materialHistory = materialsSnapshot.docs
          .map((historyDoc) => ({
            id: historyDoc.id,
            ...historyDoc.data(),
          }))
          .sort((a, b) => Number(b.createdAt || 0) - Number(a.createdAt || 0));

        const flashcardHistory = flashcardsSnapshot.docs
          .map((historyDoc) => ({
            id: historyDoc.id,
            ...historyDoc.data(),
          }))
          .sort((a, b) => Number(b.createdAt || 0) - Number(a.createdAt || 0));

        const generatedHistory = generatedHistorySnapshot.docs
          .map((historyDoc) => ({ id: historyDoc.id, ...historyDoc.data() }))
          .sort((a, b) => Number(b.createdAt || 0) - Number(a.createdAt || 0));

        setDashboardMaterialsHistory(materialHistory);
        setDashboardFlashcardHistory(flashcardHistory);
        setDashboardGeneratedHistory(generatedHistory);

        const totalMaterials = Number(data.totalMaterials || 0);
        const studySessions = Number(data.studySessions || 0);
        const completedQuizzes = Number(data.completedQuizzes || 0);
        const totalQuizScore = Number(data.totalQuizScore || 0);
        const flashcardsCreated = Number(data.flashcardsCreated || 0);

        setDashboardStats({
          totalMaterials,
          studySessions,
          completedQuizzes,
          totalQuizScore,
          averageQuizScore:
            completedQuizzes > 0
              ? Math.round(totalQuizScore / completedQuizzes)
              : 0,
          flashcardsCreated,
        });
      } catch (error) {
        console.error("Dashboard loading error:", error);
      } finally {
        if (!cancelled) {
          setDashboardLoading(false);
        }
      }
    };

    loadDashboardStats();

    return () => {
      cancelled = true;
    };
  }, [user?.uid]);

  // ========================================================
  // TEST TIMER
  // ========================================================

  useEffect(() => {
    if (!testStarted || testFinished) return;

    if (testTimeLeft <= 0) {
      finishTest();
      return;
    }

    const timer = window.setInterval(() => {
      setTestTimeLeft((previous) => Math.max(previous - 1, 0));
    }, 1000);

    return () => window.clearInterval(timer);
  }, [testStarted, testFinished, testTimeLeft]);

  // ========================================================
  // SCROLL LISTENER
  // ========================================================

  useEffect(() => {
    const handleScroll = () => {
      setShowGoUp(window.scrollY > 300);
    };

    window.addEventListener(
      "scroll",
      handleScroll
    );

    return () => {
      window.removeEventListener(
        "scroll",
        handleScroll
      );
    };
  }, []);

  // ========================================================
  // AUTO SCROLL CHAT
  // ========================================================

  useEffect(() => {
    if (!chatMessagesRef.current) {
      return;
    }

    chatMessagesRef.current.scrollTop =
      chatMessagesRef.current.scrollHeight;
  }, [chatMessages, chatLoading]);

  // ========================================================
  // STOP SPEECH ON UNMOUNT
  // ========================================================

  useEffect(() => {
    return () => {
      if ("speechSynthesis" in window) {
        window.speechSynthesis.cancel();
      }
      oralRecognitionActiveRef.current = false;
      if (oralRecognitionRef.current) {
        try { oralRecognitionRef.current.abort(); } catch { }
      }
    };
  }, []);

  // ========================================================
  // GUESS THE WORD GAME HANDLERS
  // ========================================================

  const startGuessWordGame = () => {
    const randomWord = guessWordBank[Math.floor(Math.random() * guessWordBank.length)];
    setGuessWord(randomWord);
    setGuessedLetters([]);
    setGuessInput("");
    setGuessTries(randomWord.length * 2);
    setGuessGameStarted(true);
    setGuessGameStatus("playing");
    setGuessMessage("");
  };

  const handleRevealGuessWord = () => {
    if (!guessGameStarted || guessGameStatus !== "playing") return;

    setGuessTries(0);
    setGuessGameStatus("revealed");
    setGuessMessage(`👀 The secret word was "${guessWord}".`);
    setGuessedLetters([...new Set(guessWord.split(""))]);
    setGuessInput("");
  };


  // ========================================================
  // BALLOON LETTER GAME HANDLERS
  // ========================================================

  const createBalloonRound = () => {
    const alphabet = "abcdefghijklmnopqrstuvwxyz";
    const target =
      alphabet[Math.floor(Math.random() * alphabet.length)];

    const wrongLetters = [];
    while (wrongLetters.length < 9) {
      const letter =
        alphabet[Math.floor(Math.random() * alphabet.length)];

      if (letter !== target && !wrongLetters.includes(letter)) {
        wrongLetters.push(letter);
      }
    }

    const roundLetters = [target, ...wrongLetters];

    // Create well-spaced horizontal positions so balloons do not
    // appear too close together.
    const positions = [5, 15, 25, 35, 45, 55, 65, 75, 85, 95];

    // Shuffle the balloon letters so the correct one is not predictable.
    for (let i = roundLetters.length - 1; i > 0; i--) {
      const j = Math.floor(Math.random() * (i + 1));
      [roundLetters[i], roundLetters[j]] = [
        roundLetters[j],
        roundLetters[i],
      ];
    }

    setBalloonTargetLetter(target);
    setBalloons(
      roundLetters.map((letter, index) => ({
        id: `${Date.now()}-${index}-${Math.random()}`,
        letter,
        left: positions[index],
        delay: Math.random() * 0.45,
        duration: 5 + Math.random() * 2,
        status: "falling",
      }))
    );
    setBalloonGameMessage("");
  };

  const startBalloonGame = () => {
    setBalloonScore(0);
    setBalloonGameStarted(true);
    setBalloonGameMessage("");
    createBalloonRound();
  };

  const closeBalloonGame = () => {
    setBalloonGameStarted(false);
    setBalloons([]);
    setBalloonTargetLetter("");
    setBalloonGameMessage("");
    setBalloonScore(0);
  };

  const handleBalloonClick = (balloon) => {
    if (!balloonGameStarted || balloon.status !== "falling") {
      return;
    }

    if (balloon.letter === balloonTargetLetter) {
      setBalloonScore((score) => score + 1);
      setBalloonGameMessage("🎉 Correct! +1");

      // Immediately begin the next round.
      setTimeout(() => {
        if (balloonGameStarted) {
          createBalloonRound();
        }
      }, 250);
    } else {
      setBalloons((current) =>
        current.map((item) =>
          item.id === balloon.id
            ? { ...item, status: "wrong" }
            : item
        )
      );
      setBalloonGameMessage("✕ Wrong balloon!");
    }
  };

  const handleBalloonRoundEnd = () => {
    if (!balloonGameStarted) {
      return;
    }

    setBalloonGameMessage("💨 The balloons reached the bottom!");

    // Generate a new target/round after the current round finishes.
    setTimeout(() => {
      if (balloonGameStarted) {
        createBalloonRound();
      }
    }, 350);
  };

  const handleGuessLetter = () => {
    const letter = guessInput.trim().toLowerCase();
    if (!guessGameStarted || guessGameStatus !== "playing") return;
    if (!/^[a-z]$/.test(letter)) {
      setGuessMessage("Enter one English letter (a-z).");
      setGuessInput("");
      return;
    }
    if (guessedLetters.includes(letter)) {
      setGuessMessage("You already tried that letter.");
      setGuessInput("");
      return;
    }
    const nextGuessedLetters = [...guessedLetters, letter];
    const nextTries = Math.max(guessTries - 1, 0);
    setGuessedLetters(nextGuessedLetters);
    setGuessTries(nextTries);
    setGuessInput("");
    if (guessWord.includes(letter)) {
      const solved = guessWord.split("").every((character) => nextGuessedLetters.includes(character));
      if (solved) {
        setGuessGameStatus("won");
        setGuessMessage("🎉 Success! You guessed the word!");
      } else {
        setGuessMessage("✓ Correct character!");
      }
      return;
    }
    if (nextTries <= 0) {
      setGuessGameStatus("lost");
      setGuessMessage(`😔 Game over! The word was "${guessWord}".`);
    } else {
      setGuessMessage(`✕ Wrong character. ${nextTries} tries left.`);
    }
  };

  const handleGuessInputKeyDown = (event) => {
    if (event.key === "Enter") {
      event.preventDefault();
      handleGuessLetter();
    }
  };

  // ========================================================
  // SCROLL TOP
  // ========================================================

  const scrollToTop = () => {
    window.scrollTo({
      top: 0,
      behavior: "smooth",
    });
  };

  // ========================================================
  // STOP SPEECH
  // ========================================================

  const stopSpeech = () => {
    if ("speechSynthesis" in window) {
      window.speechSynthesis.cancel();
      setIsSpeaking(false);
    }
  };

  // ========================================================
  // FIREBASE AUTHENTICATION HANDLERS
  // ========================================================

  const handleAuthSubmit = async (event) => {
    const fb = await getFirebase();
    event.preventDefault();
    setAuthError("");
    setAuthSuccess("");

    const isSignup = authView === "signup";
    const email = authForm.email.trim();
    const password = authForm.password;

    if (isSignup) {
      if (!authForm.name.trim()) {
        setAuthError("Please enter your full name.");
        return;
      }

      if (password !== authForm.confirmPassword) {
        setAuthError("Passwords do not match.");
        return;
      }
    }

    setAuthLoading(true);

    try {
      if (isSignup) {
        const credential = await fb.createUserWithEmailAndPassword(
          fb.auth,
          email,
          password
        );

        const firebaseUser = credential.user;
        const displayName = authForm.name.trim();

        await fb.updateProfile(firebaseUser, {
          displayName,
        });

        await fb.setDoc(
          fb.doc(fb.db, "users", firebaseUser.uid),
          {
            uid: firebaseUser.uid,
            email: firebaseUser.email,
            displayName,
            plan: "free",
            totalMaterials: 0,
            studySessions: 0,
            completedQuizzes: 0,
            totalQuizScore: 0,
            flashcardsCreated: 0,
            createdAt: fb.serverTimestamp(),
            updatedAt: fb.serverTimestamp(),
          },
          { merge: true }
        );

        // Send the verification email before signing the new user out.
        await fb.sendEmailVerification(firebaseUser);
        await fb.signOut(fb.auth);

        setUser(null);
        setAuthView("signup");
        setAuthSuccess(
          `We sent a verification link to ${email}. Please check your inbox (and spam folder), then verify your email before logging in.`
        );
        setAuthForm((previous) => ({
          ...previous,
          password: "",
          confirmPassword: "",
        }));
      } else {
        const credential = await fb.signInWithEmailAndPassword(
          fb.auth,
          email,
          password
        );

        if (!credential.user.emailVerified) {
          await fb.signOut(fb.auth);
          setUser(null);
          setAuthView("login");
          setAuthError("Please verify your email address using the link we sent you before logging in.");
          return;
        }

        setUser(credential.user);
        setAuthView("app");
      }

      if (!isSignup) {
        setAuthForm({
          name: "",
          email: "",
          password: "",
          confirmPassword: "",
        });
      }
      setAuthError("");
    } catch (error) {
      console.error("Firebase authentication error:", error);

      switch (error.code) {
        case "auth/email-already-in-use":
          setAuthError("This email is already registered.");
          break;
        case "auth/invalid-email":
          setAuthError("Please enter a valid email address.");
          break;
        case "auth/weak-password":
          setAuthError("Password should be at least 6 characters.");
          break;
        case "auth/invalid-credential":
          setAuthError("Invalid email or password.");
          break;
        case "auth/wrong-password":
          setAuthError("Password is incorrect!");
          break;
        case "auth/user-not-found":
          setAuthError("Account does not exist.");
          break;
        case "auth/network-request-failed":
          setAuthError(
            "Failed: Check your internet connection."
          );
          break;
        case "auth/operation-not-allowed":
          setAuthError(
            "Email/password sign-in is not enabled in Firebase Authentication."
          );
          break;
        default:
          setAuthError(error.message || "Authentication failed.");
      }
    } finally {
      setAuthLoading(false);
    }
  };

  const handleForgotPassword = async () => {
    const fb = await getFirebase();
    setAuthError("");

    const email = authForm.email.trim();

    if (!email) {
      setAuthError("Enter your email address first.");
      return;
    }

    setAuthLoading(true);

    try {
      await fb.sendPasswordResetEmail(fb.auth, email);
      setAuthError("Password reset email sent. Check your inbox.");
    } catch (error) {
      console.error("Password reset error:", error);

      if (error.code === "auth/user-not-found") {
        setAuthError("No account was found with this email.");
      } else if (error.code === "auth/invalid-email") {
        setAuthError("Please enter a valid email address.");
      } else {
        setAuthError(error.message || "Could not send the reset email.");
      }
    } finally {
      setAuthLoading(false);
    }
  };

  const openAuth = (view) => {
    setAuthError("");
    setAuthSuccess("");
    setAuthView(view);
  };

  // Google sign-in. The existing email/password flow and the
  // email-verification enforcement are unchanged. Google accounts
  // come back with a verified email; an unverified result is still
  // signed out, exactly like the email/password path.
  const handleGoogleSignIn = async () => {
    const fb = await getFirebase();
    setAuthError("");
    setAuthSuccess("");
    setGoogleLoading(true);
    try {
      const provider = new fb.GoogleAuthProvider();
      const credential = await fb.signInWithPopup(fb.auth, provider);
      const firebaseUser = credential.user;

      if (!firebaseUser.emailVerified) {
        await fb.signOut(fb.auth);
        setUser(null);
        setAuthError("Please verify your Google account email before signing in.");
        return;
      }

      // Create the user doc on first Google sign-in (with the default
      // free plan). Never overwrite an existing doc's plan.
      const userDocRef = fb.doc(fb.db, "users", firebaseUser.uid);
      const userSnapshot = await fb.getDoc(userDocRef);
      if (!userSnapshot.exists()) {
        await fb.setDoc(userDocRef, {
          uid: firebaseUser.uid,
          email: firebaseUser.email,
          displayName: firebaseUser.displayName || "",
          plan: "free",
          totalMaterials: 0,
          studySessions: 0,
          completedQuizzes: 0,
          totalQuizScore: 0,
          flashcardsCreated: 0,
          createdAt: fb.serverTimestamp(),
          updatedAt: fb.serverTimestamp(),
        });
      } else {
        await fb.setDoc(userDocRef, { updatedAt: fb.serverTimestamp() }, { merge: true });
      }

      setUser(firebaseUser);
      setAuthView("app");
    } catch (error) {
      console.error("Google sign-in error:", error);
      if (error.code === "auth/popup-blocked") {
        setAuthError("The Google sign-in popup was blocked. Please allow popups for this site and try again.");
      } else if (error.code === "auth/popup-closed-by-user") {
        setAuthError("The Google sign-in window was closed before finishing. Please try again.");
      } else if (error.code === "auth/operation-not-allowed") {
        setAuthError("Google sign-in is not enabled yet. Ask the StudyQue team to enable Google in Firebase Authentication → Sign-in method.");
      } else if (error.code === "auth/cancelled-popup-request") {
        setAuthError("Another sign-in window is already open. Please finish it and try again.");
      } else {
        setAuthError(error.message || "Google sign-in failed. Please try again.");
      }
    } finally {
      setGoogleLoading(false);
    }
  };

  const dismissOnboarding = () => {
    try {
      localStorage.setItem("studyflow_onboarding_seen", "true");
    } catch { /* ignore */ }
    setShowOnboarding(false);
  };

  // Load the built-in sample lecture into the material input so the
  // user can try Summary / Flashcards / Quiz instantly.
  const loadSampleLecture = () => {
    dismissOnboarding();
    setText(SAMPLE_LECTURE_TEXT);
    setFile(null);
    setFiles([]);
    setMaterialReady(false);
    setResult("");
    setResultLanguage("");
    setFlashcards([]);
    setFlashcardIndex(0);
    setFlashcardFlipped(false);
    setMode("summary");
    setAppView("app");
    requestAnimationFrame(() => {
      document.getElementById("inputcard")?.scrollIntoView({
        behavior: "smooth",
        block: "start",
      });
    });
  };

  // After account deletion: clear local state and return to the
  // public landing page.
  const handleAccountDeleted = async () => {
    try {
      localStorage.removeItem("studyflow_onboarding_seen");
    } catch { /* ignore */ }
    setUser(null);
    setUserPlan("free");
    setAppView("app");
    setShowOnboarding(false);
    setAuthView("welcome");
    setText("");
    setResult("");
    setFlashcards([]);
    setChatMessages([]);
  };

  // Open a public page (?page=privacy / ?page=terms) and keep the URL
  // in sync so the page is a real, shareable entry point. Going home
  // always resets the URL to "/" (a 404 path must not survive the trip).
  const openPublicPage = (page) => {
    setAuthError("");
    setAuthSuccess("");
    setAuthView(page);
    try {
      const url = page === "welcome" ? "/" : `${window.location.pathname}?page=${page}`;
      window.history.pushState(null, "", url);
    } catch { /* ignore */ }
  };

  const handleLogout = async () => {
    const fb = await getFirebase();
    setMobileMenuOpen(false);
    setShowDashboard(false);
    setDashboardHistoryType(null);

    try {
      await fb.signOut(fb.auth);
    } catch (error) {
      console.error("Logout error:", error);
    }

    setUser(null);
    setAuthView("welcome");
    setAuthForm({
      name: "",
      email: "",
      password: "",
      confirmPassword: "",
    });
    setAuthError("");

    setText("");
    setFile(null);
    setFiles([]);
    setMaterialReady(false);
    setResult("");
    setResultLanguage("");
    setFlashcards([]);
    setFlashcardIndex(0);
    setFlashcardFlipped(false);
    setChatMessages([]);
    setChatQuestion("");
    setChatOpen(false);
    setTestQuestions([]);
    setTestAnswers({});
    setTestStarted(false);
    setTestFinished(false);
    setTestScore(0);
    setResultSaved(false);
    setFlashcardsSaved(false);
    setTestSaved(false);
    setAiDetectionSaved(false);
    setDashboardStats({
      totalMaterials: 0,
      studySessions: 0,
      completedQuizzes: 0,
      totalQuizScore: 0,
      averageQuizScore: 0,
      flashcardsCreated: 0,
    });
    setDashboardMaterialsHistory([]);
    setDashboardFlashcardHistory([]);
    setDashboardGeneratedHistory([]);
    setDashboardHistoryType(null);
    testSubmissionRecordedRef.current = false;
    stopSpeech();
  };

  // ========================================================
  // DASHBOARD HISTORY HANDLERS
  // ========================================================

  const toggleDashboardHistory = (type) => {
    setDashboardHistoryType((previous) =>
      previous === type ? null : type
    );
  };

  const closeDashboardHistory = () => {
    // Closing the History page returns to the main study workspace.
    // It must not reveal the Dashboard cards as a side effect.
    setDashboardHistoryType(null);
    setShowDashboard(false);
  };

  const closeOpenedHistoryContent = () => {
    stopSpeech();
    setResult("");
    setResultLanguage("");
    setAiDetectionReport(null);
    setAiDetectionSaved(false);
    setAiDetectionNotice("");
    setFlashcards([]);
    setFlashcardIndex(0);
    setFlashcardFlipped(false);
    setMindmap(null);
    setTestQuestions([]);
    setTestAnswers({});
    setTestIndex(0);
    setTestStarted(false);
    setTestFinished(false);
    setTestTimeLeft(0);
    setTestTotalSeconds(0);
    setTestScore(0);
    setTranscriptionText("");
    setTranscriptionLanguage("");

    if (openedFromHistory) {
      setOpenedFromHistory(false);
      setShowDashboard(true);
      setDashboardHistoryType("generated");
      requestAnimationFrame(() => {
        document.getElementById("dashboard-section")?.scrollIntoView({
          behavior: "smooth",
          block: "start",
        });
      });
    }
  };

  // Write one generated result to the signed-in user's private Firestore
  // subcollection. Keep documents below Firestore's 1 MiB limit.
  // Returns true only when the document was actually written, so the
  // explicit Save buttons can flip to "Saved ✓" (and stay clickable for
  // a retry) based on the real outcome. Called ONLY from the explicit
  // Save buttons below — except transcription, which still auto-saves
  // its transcript (material history, out of scope for this change).
  const getCurrentSourceFileNames = () => {
    if (Array.isArray(files) && files.length) {
      return files.map((selectedFile) => selectedFile.name).filter(Boolean);
    }
    if (file?.name) return [file.name];
    return ["Pasted study material"];
  };

  const saveGeneratedHistory = async ({ title, type, kind = "text", content, sourceFiles, language = "english", contentMode = mode }) => {
    const fb = await getFirebase();
    if (!user?.uid || content == null) return false;

    const historyItem = {
      title: String(title || type || "Generated study content").slice(0, 180),
      type: String(type || "Generated content"),
      kind,
      content,
      sourceFiles: Array.isArray(sourceFiles) && sourceFiles.length
        ? sourceFiles
        : getCurrentSourceFileNames(),
      language: language || "english",
      mode: contentMode || "summary",
      userId: user.uid,
      createdAt: Date.now(),
    };

    const bytes = new TextEncoder().encode(JSON.stringify(historyItem)).length;
    if (bytes > 850 * 1024) {
      console.warn("Generated result is too large for a single Firestore history document; it was not saved.");
      return false;
    }

    try {
      const historyRef = await fb.addDoc(
        fb.collection(fb.db, "users", user.uid, "generatedHistory"),
        historyItem
      );
      setDashboardGeneratedHistory((previous) => [
        { id: historyRef.id, ...historyItem },
        ...previous,
      ]);
      return true;
    } catch (error) {
      console.error("Could not save generated content history:", error);
      return false;
    }
  };

  // ========================================================
  // EXPLICIT SAVE — a generated result is stored in history
  // ONLY when the user taps its Save button. Nothing on any
  // generation path calls saveGeneratedHistory any more
  // (except transcription, which is material history).
  // ========================================================

  const handleSaveResult = async () => {
    if (!result?.trim() || resultSaved || saveBusyRef.current.result) return;
    if (!user?.uid) { alert("Please sign in to save this result."); return; }
    saveBusyRef.current.result = true;
    try {
      const saved = await saveGeneratedHistory({
        title: `${({ summary: "Summary", explain: "Explanation", quiz: "Quiz", notes: "Study Notes" })[mode] || mode} - ${new Date().toLocaleDateString()}`,
        type: ({ summary: "Summary", explain: "Explanation", quiz: "Quiz", notes: "Study Notes" })[mode] || mode,
        kind: "text",
        content: result,
        sourceFiles: getCurrentSourceFileNames(),
        language: resultLanguage || "english",
        contentMode: mode,
      });
      if (saved) setResultSaved(true);
      else alert("Could not save this result. Please try again.");
    } finally {
      saveBusyRef.current.result = false;
    }
  };

  const handleSaveFlashcards = async () => {
    const fb = await getFirebase();
    if (!flashcards?.length || flashcardsSaved || saveBusyRef.current.flashcards) return;
    if (!user?.uid) { alert("Please sign in to save these flashcards."); return; }
    saveBusyRef.current.flashcards = true;
    try {
      // Flashcards have a second history store (the Content History
      // "previous flashcards" list), which used to auto-save too. Both
      // stores are now written only from this explicit Save.
      const sourceFileNames = files.length
        ? files.map((selectedFile) => selectedFile.name)
        : file?.name
          ? [file.name]
          : ["Pasted study material"];
      const flashcardHistoryItem = {
        cards: flashcards,
        fileNames: sourceFileNames,
        createdAt: Date.now(),
      };
      const historyDoc = await fb.addDoc(
        fb.collection(fb.db, "users", user.uid, "flashcardHistory"),
        flashcardHistoryItem
      );
      setDashboardFlashcardHistory((previous) => [
        { id: historyDoc.id, ...flashcardHistoryItem },
        ...previous,
      ]);
      const saved = await saveGeneratedHistory({
        title: `Flashcards - ${new Date().toLocaleDateString()}`,
        type: "Flashcards",
        kind: "flashcards",
        content: { kind: "flashcards", cards: flashcards },
        sourceFiles: getCurrentSourceFileNames(),
        contentMode: "flashcards",
      });
      if (saved) setFlashcardsSaved(true);
      else alert("Could not save these flashcards. Please try again.");
    } catch (error) {
      console.error("Could not save flashcards history:", error);
      alert("Could not save these flashcards. Please try again.");
    } finally {
      saveBusyRef.current.flashcards = false;
    }
  };

;

  const handleSaveTest = async () => {
    if (!testQuestions?.length || testSaved || saveBusyRef.current.test) return;
    if (!user?.uid) { alert("Please sign in to save this test."); return; }
    saveBusyRef.current.test = true;
    try {
      const saved = await saveGeneratedHistory({
        title: `Test Concepts - ${new Date().toLocaleDateString()}`,
        type: "Test Concepts",
        kind: "test",
        content: { kind: "test", questions: testQuestions },
        sourceFiles: getCurrentSourceFileNames(),
        contentMode: "test",
      });
      if (saved) setTestSaved(true);
      else alert("Could not save this test. Please try again.");
    } finally {
      saveBusyRef.current.test = false;
    }
  };

  const handleCheckAIDetection = async () => {
    if (processing) { alert("Your study material is still processing. Please wait."); return; }
    const documentText = getCurrentMaterialText();
    setAiDetectionNotice("");
    setAiDetectionReport(null);
    setAiDetectionSaved(false);
    // ROUND 79: a fresh check is a new result, not a history-opened one —
    // without this, opening any saved item left openedFromHistory true and
    // the Save button stayed hidden for every later check until the result
    // section was closed (pre-existing since Round 68; same flag the close
    // button clears in closeOpenedHistoryContent).
    setOpenedFromHistory(false);
    setResult("");
    setResultSaved(false);
    if (!documentText) {
      setAiDetectionNotice("Please upload a PDF or Word document, or paste your text above, then tap Check if AI-written.");
      setTimeout(() => document.getElementById("result-section")?.scrollIntoView({ behavior: "smooth", block: "start" }), 100);
      return;
    }
    // Daily limit: 2 AI Detector checks per day (localStorage counter).
    if (remainingAIDetectorChecks() <= 0) {
      setAiDetectionNotice(`You've used your ${AI_DETECTOR_DAILY_LIMIT} Plagiarism Checker checks for today — come back tomorrow. OR Upgrade your Plan`);
      setTimeout(() => document.getElementById("result-section")?.scrollIntoView({ behavior: "smooth", block: "start" }), 100);
      return;
    }
    setAiDetectionChecking(true);
    stopSpeech();
    setTimeout(() => document.getElementById("result-section")?.scrollIntoView({ behavior: "smooth", block: "start" }), 100);
    try {
      // Local and synchronous — one tick so the "Checking…" state paints.
      await new Promise((resolve) => setTimeout(resolve, 50));
      const report = detectAIText(documentText);
      recordAIDetectorCheck();
      setAiDetectionRemaining(remainingAIDetectorChecks());
      setAiDetectionReport(report);
    } finally {
      setAiDetectionChecking(false);
    }
  };

;

  const handleSaveAIDetection = async () => {
    if (!aiDetectionReport || aiDetectionSaved || saveBusyRef.current.aiDetector) return;
    if (!user?.uid) { alert("Please sign in to save this AI detection report."); return; }
    saveBusyRef.current.aiDetector = true;
    try {
      const sourceNames = getCurrentSourceFileNames().filter((name) => name !== "Pasted study material");
      const saved = await saveGeneratedHistory({
        title: sourceNames[0] ? `Plagiarism Check - ${sourceNames[0]}` : "Plagiarism Check",
        type: "Plagiarism Check",
        kind: "ai-detector",
        content: { kind: "ai-detector", report: aiDetectionReport },
        sourceFiles: getCurrentSourceFileNames(),
        contentMode: "ai-detector",
      });
      if (saved) setAiDetectionSaved(true);
      else alert("Could not save this AI detection report. Please try again.");
    } finally {
      saveBusyRef.current.aiDetector = false;
    }
  };

;

  const historyContentAsText = (historyItem) => {
    const value = historyItem?.content;
    if (typeof value === "string") return value;
    if (value?.kind === "flashcards" || Array.isArray(value?.cards)) {
      return (value.cards || []).map((card, index) =>
        `Flashcard ${index + 1}\nFront: ${card.front || ""}\nBack: ${card.back || ""}`
      ).join("\n\n");
    }
    if (value?.kind === "test" || Array.isArray(value?.questions)) {
      return (value.questions || []).map((question, index) =>
        `Question ${index + 1}: ${question.question || ""}\n${(question.options || []).map((option, optionIndex) => `${String.fromCharCode(65 + optionIndex)}. ${option}`).join("\n")}\nCorrect answer: ${question.answer || ""}`
      ).join("\n\n");
    }
    if (value?.kind === "mindmap" || value?.mindmap) {
      return mindmapToText(value?.mindmap || value);
    }
    if (value?.kind === "plagiarism" || value?.report) {
      return aiDetectionReportAsText(value?.report || value);
    }
    if (value?.text) return value.text;
    return JSON.stringify(value ?? "", null, 2);
  };

  const downloadHistoryPdf = async (historyItem) => {
    if (!historyItem) return;
    try {
      const textContent = historyContentAsText(historyItem);
      const html2pdfModule = await import("html2pdf.js");
      const html2pdf = html2pdfModule.default || html2pdfModule;
      const wrapper = document.createElement("div");
      wrapper.style.cssText = "font-family: Arial, sans-serif; color: #172033; background: #fff; padding: 24px; width: 720px; box-sizing: border-box;";

      // Website logo + name
      const brandHeader = document.createElement("div");

      brandHeader.style.cssText = `
  display: flex;
  align-items: center;
  justify-content: center;
  gap: 12px;
  margin-bottom: 18px;
  width: 100%;
`;

      const logo = document.createElement("img");

      // Embedded PNG data URI: html2canvas cannot render SVG <img>
      // elements reliably, so the SVG came out as a broken-image mark.
      logo.src = LOGO_PNG_DATA_URI;
      logo.alt = "StudyQue Logo";

      logo.style.cssText = `
  width: 48px;
  height: 48px;
  object-fit: contain;
`;

      const heading = document.createElement("h1");

      heading.textContent = "StudyQue";

      heading.style.cssText = `
  font-size: 28px;
  font-weight: 700;
  margin: 0;
  color: #0511b3;
`;

      brandHeader.appendChild(logo);
      brandHeader.appendChild(heading);

      wrapper.appendChild(brandHeader);

      // Ensure logo loads before PDF generation
      try {
        await logo.decode();
      } catch (error) {
        console.warn("Could not load StudyQue logo:", error);
      }
      const metadata = document.createElement("p");
      const date = new Date(Number(historyItem.createdAt || Date.now()));
      metadata.textContent = `${historyItem.type || "Study content"} • ${date.toLocaleString()} • Source files: ${(historyItem.sourceFiles || []).join(", ") || "Pasted study material"}`;
      metadata.style.cssText = "font-size: 13px; color: #5b6475; border-bottom: 1px solid #dce3ef; padding-bottom: 12px; margin-bottom: 18px;";
      wrapper.appendChild(metadata);

      const body = document.createElement("div");
      body.dir = /[\u0600-\u06ff]/.test(textContent) ? "auto" : "ltr";
      body.style.cssText = "font-size: 12px; line-height: 1.7; overflow-wrap: anywhere;";
      // Round 101: headings bold in the PDF too — same rule as the
      // on-screen renderer (isResultHeadingLine), one <p> per line.
      const historyLines = textContent.split("\n");
      historyLines.forEach((line, lineIndex) => {
        const p = document.createElement("p");
        p.style.cssText = "margin: 0 0 8px;";
        const hasFollowing = historyLines.slice(lineIndex + 1).some((later) => later.trim() !== "");
        if (isResultHeadingLine(line, hasFollowing)) {
          const strong = document.createElement("strong");
          strong.textContent = line;
          p.appendChild(strong);
        } else {
          p.textContent = line || "\u00A0";
        }
        body.appendChild(p);
      });
      wrapper.appendChild(body);

      await html2pdf().set({
        margin: [10, 10, 12, 10],
        filename: `StudyQue ${historyItem.type || "Generated Content"}`.replace(/[^a-z0-9-_ ]+/gi, "").trim(),
        image: { type: "jpeg", quality: 0.96 },
        html2canvas: { scale: 2, useCORS: true, backgroundColor: "#ffffff" },
        jsPDF: { unit: "mm", format: "a4", orientation: "portrait" },
        pagebreak: { mode: ["css", "legacy"] },
      }).from(wrapper).save();
    } catch (error) {
      console.error("History PDF download failed:", error);
      alert("Could not create the PDF. Please try again.");
    }
  };

  const openGeneratedHistoryItem = (historyItem) => {
    const value = historyItem?.content;
    setOpenedFromHistory(true);
    setAiDetectionReport(null);
    setAiDetectionSaved(false);
    setAiDetectionNotice("");
    setDashboardHistoryType(null);
    setShowDashboard(false);
    stopSpeech();

    if (historyItem.kind === "flashcards" || value?.kind === "flashcards") {
      const cards = value?.cards || value;
      if (!Array.isArray(cards)) return;
      setFlashcards(cards);
      setFlashcardIndex(0);
      setFlashcardFlipped(false);
      setFlashcardsSaved(true);
      setTimeout(() => document.getElementById("flashcards-section")?.scrollIntoView({ behavior: "smooth", block: "start" }), 100);
      return;
    }

    if (historyItem.kind === "test" || value?.kind === "test") {
      const questions = value?.questions || [];
      if (!questions.length) return;
      setTestQuestions(questions);
      setTestAnswers({});
      setTestIndex(0);
      setTestScore(0);
      setTestFinished(false);
      setTestStarted(false);
      testSubmissionRecordedRef.current = false;
      setTestTotalSeconds(questions.length * 60);
      setTestTimeLeft(questions.length * 60);
      setTestSaved(true);
      setTimeout(() => document.getElementById("test-concepts-section")?.scrollIntoView({ behavior: "smooth", block: "start" }), 100);
      return;
    }

    if (historyItem.kind === "mindmap" || value?.kind === "mindmap") {
      const tree = value?.mindmap || value;
      if (!tree?.topic) return;
      setMindmap(tree);
      setTimeout(() => document.getElementById("mindmap-section")?.scrollIntoView({ behavior: "smooth", block: "start" }), 100);
      return;
    }

    if (historyItem.kind === "ai-detector" || value?.kind === "ai-detector") {
      const report = value?.report || value;
      if (!report || typeof report.percentage !== "number") return;
      setMode("ai-detector");
      setAiDetectionReport(report);
      setAiDetectionSaved(true);
      setResult("");
      setTimeout(() => document.getElementById("result-section")?.scrollIntoView({ behavior: "smooth", block: "start" }), 100);
      return;
    }

    if (historyItem.kind === "plagiarism" || value?.kind === "plagiarism") {
      const report = value?.report || value;
      if (!report || typeof report.percentage !== "number") return;
      setMode("ai-detector");
      setAiDetectionReport({ ...report, legacy: true });
      setAiDetectionSaved(true);
      setResult("");
      setTimeout(() => document.getElementById("result-section")?.scrollIntoView({ behavior: "smooth", block: "start" }), 100);
      return;
    }

    if (historyItem.kind === "transcription" || value?.kind === "transcription") {
      setTranscriptionText(value?.text || "");
      setTranscriptionLanguage(historyItem.language || "unknown");
      setTimeout(() => document.getElementById("transcribing-section")?.scrollIntoView({ behavior: "smooth", block: "start" }), 100);
      return;
    }

    setMode(historyItem.mode || "summary");
    setResult(typeof value === "string" ? value : value?.text || historyContentAsText(historyItem));
    setResultLanguage(historyItem.language || "english");
    setResultSaved(true);
    setTimeout(() => document.getElementById("result-section")?.scrollIntoView({ behavior: "smooth", block: "start" }), 100);
  };

  const openPreviousFlashcards = (historyItem) => {
    if (!Array.isArray(historyItem?.cards) || !historyItem.cards.length) {
      return;
    }

    setFlashcards(historyItem.cards);
    setFlashcardIndex(0);
    setFlashcardFlipped(false);
    setFlashcardsSaved(true);
    setOpenedFromHistory(true);
    setDashboardHistoryType(null);

    setTimeout(() => {
      document
        .getElementById("flashcards-section")
        ?.scrollIntoView({
          behavior: "smooth",
          block: "start",
        });
    }, 100);
  };

  // ========================================================
  // PROCESS MULTIPLE FILES
  // ========================================================

  // Compress large camera/photos in the browser before uploading. This reduces
  // upload time and OCR latency; if the browser cannot decode the format, keep
  // the original file and let the backend handle it.
  const compressStudyImage = async (file) => {
    if (!file || !file.type?.startsWith("image/") || file.size < 1.2 * 1024 * 1024) return file;
    if (!("createImageBitmap" in window)) return file;
    try {
      const bitmap = await createImageBitmap(file);
      const maxDimension = 2000;
      const scale = Math.min(1, maxDimension / Math.max(bitmap.width, bitmap.height));
      const canvas = document.createElement("canvas");
      canvas.width = Math.max(1, Math.round(bitmap.width * scale));
      canvas.height = Math.max(1, Math.round(bitmap.height * scale));
      const context = canvas.getContext("2d", { alpha: false });
      context.drawImage(bitmap, 0, 0, canvas.width, canvas.height);
      bitmap.close?.();
      const blob = await new Promise((resolve) => canvas.toBlob(resolve, "image/jpeg", 0.82));
      if (!blob || blob.size >= file.size) return file;
      const baseName = file.name.replace(/\.[^.]+$/, "") || "study-image";
      return new File([blob], `${baseName}.jpg`, { type: "image/jpeg", lastModified: Date.now() });
    } catch (error) {
      console.warn("Image compression skipped:", error);
      return file;
    }
  };

  const processFiles = async (selectedFiles, options = {}) => {
    const fb = await getFirebase();
    const requestId = ++materialRequestIdRef.current;
    const incomingFiles = Array.from(selectedFiles || []).filter(Boolean);
    const replaceExisting = options.replace === true;

    if (!incomingFiles.length) return;

    // New selections are added to the current selection instead of replacing it.
    const previousFiles = files;
    const previousMaterialText = processedMaterialText;
    const previousMaterialReady = materialReady;
    const sameFile = (first, second) =>
      first.name === second.name &&
      first.size === second.size &&
      first.lastModified === second.lastModified;
    const fileCacheKey = (selectedFile) =>
      `${selectedFile.name}\u0000${selectedFile.size}\u0000${selectedFile.lastModified}`;

    const newlyAddedFiles = replaceExisting
      ? []
      : incomingFiles.filter(
        (candidate) => !previousFiles.some((existing) => sameFile(existing, candidate))
      );

    const combinedFiles = replaceExisting
      ? incomingFiles
      : [...previousFiles, ...newlyAddedFiles];

    if (!newlyAddedFiles.length && !replaceExisting) {
      alert("These files are already selected.");
      return;
    }

    if (combinedFiles.length > 10) {
      alert(`You can select up to 10 files in total. You currently have ${previousFiles.length} selected.`);
      return;
    }

    if (!combinedFiles.length) {
      setFiles([]);
      setFile(null);
      setProcessedMaterialText("");
      setMaterialReady(false);
      setResult("");
      setFlashcards([]);
      return;
    }

    setProcessing(true);
    setFiles(combinedFiles);
    setFile(combinedFiles[0] || null);
    setResult("");
    setResultLanguage("");
    setMaterialReady(false);
    setProcessedMaterialText("");
    setFlashcards([]);
    setFlashcardIndex(0);
    setFlashcardFlipped(false);
    setChatMessages([]);
    setChatQuestion("");
    stopSpeech();

    try {
      const cache = extractedFileTextCacheRef.current;
      const missingFiles = combinedFiles.filter(
        (selectedFile) => !cache.has(fileCacheKey(selectedFile))
      );
      let fallbackMaterialText = "";

      if (missingFiles.length) {
        const formData = new FormData();
        // Only uncached files are uploaded. Adding one file to an existing
        // selection, or removing one, no longer re-analyses everything.
        const uploadFiles = await Promise.all(missingFiles.map(compressStudyImage));
        if (requestId !== materialRequestIdRef.current) return;
        uploadFiles.forEach((selectedFile) => formData.append("files", selectedFile));

        const data = await apiRequest("/api/material", {
          method: "POST",
          body: formData,
        });

        if (!data.success) {
          throw new Error(data.error || "Could not process the selected files.");
        }
        if (requestId !== materialRequestIdRef.current) return;

        if (Array.isArray(data.fileTexts) && data.fileTexts.length === missingFiles.length) {
          missingFiles.forEach((selectedFile, index) => {
            cache.set(fileCacheKey(selectedFile), data.fileTexts[index]?.text || "");
          });
        } else {
          // Older backend fallback: use its combined text for this request.
          fallbackMaterialText = data.materialText || "";
        }
      }

      let combinedMaterialText = fallbackMaterialText;
      if (combinedMaterialText && missingFiles.length !== combinedFiles.length) {
        const cachedParts = combinedFiles
          .filter((selectedFile) => cache.has(fileCacheKey(selectedFile)))
          .map((selectedFile) => {
            const extractedText = cache.get(fileCacheKey(selectedFile)) || "";
            return extractedText
              ? `\n\n===== ${selectedFile.name} =====\n\n${extractedText}`
              : "";
          })
          .filter(Boolean);
        combinedMaterialText = [...cachedParts, combinedMaterialText]
          .join("\n")
          .trim()
          .slice(0, 120000);
      }
      if (!combinedMaterialText) {
        combinedMaterialText = combinedFiles
          .map((selectedFile) => {
            const extractedText = cache.get(fileCacheKey(selectedFile)) || "";
            return extractedText
              ? `\n\n===== ${selectedFile.name} =====\n\n${extractedText}`
              : "";
          })
          .filter(Boolean)
          .join("\n")
          .trim()
          .slice(0, 120000);
      }

      if (!combinedMaterialText) {
        throw new Error("No readable files were selected.");
      }

      setProcessedMaterialText(combinedMaterialText);
      setMaterialReady(true);

      // Count/save only newly added files, in the background. The material
      // is ready immediately; Firestore bookkeeping must not keep the
      // analysing state (or the Generate buttons) waiting.
      if (newlyAddedFiles.length && user?.uid) {
        setDashboardStats((previous) => ({
          ...previous,
          totalMaterials: previous.totalMaterials + newlyAddedFiles.length,
          studySessions: previous.studySessions + 1,
        }));

        void (async () => {
          try {
            const userRef = fb.doc(fb.db, "users", user.uid);
            await fb.setDoc(
              userRef,
              {
                totalMaterials: fb.increment(newlyAddedFiles.length),
                studySessions: fb.increment(1),
                updatedAt: fb.serverTimestamp(),
              },
              { merge: true }
            );
            const materialHistoryItem = {
              fileNames: newlyAddedFiles.map((selectedFile) => selectedFile.name),
              createdAt: Date.now(),
            };
            const historyDoc = await fb.addDoc(
              fb.collection(fb.db, "users", user.uid, "materialHistory"),
              materialHistoryItem
            );
            setDashboardMaterialsHistory((previous) => [
              { id: historyDoc.id, ...materialHistoryItem },
              ...previous,
            ]);
          } catch (historyError) {
            console.error("Could not save material history:", historyError);
          }
        })();
      }
    } catch (error) {
      if (requestId !== materialRequestIdRef.current) return;
      console.error("File processing error:", error);
      alert(error.message || "Could not process the uploaded files.");
      // Restore the previous selection and its already-analysed material.
      setFiles(previousFiles);
      setFile(previousFiles[0] || null);
      setProcessedMaterialText(previousMaterialText);
      setMaterialReady(previousMaterialReady);
    } finally {
      if (requestId === materialRequestIdRef.current) {
        setProcessing(false);
      }
    }
  };

  const handleRemoveSelectedFile = async (removeIndex) => {
    const remainingFiles = files.filter((_, index) => index !== removeIndex);

    if (!remainingFiles.length) {
      // Stop generation only when the final selected file is removed.
      // Removing one of several files must leave the current generation running.
      const wasGenerationRunning = Boolean(
        generationAbortControllerRef.current &&
        !generationAbortControllerRef.current.signal.aborted
      );

      generationAbortControllerRef.current?.abort();

      if (wasGenerationRunning) {
        alert(
          "Cancelled, File(s) removed."
        );
      }
      generationAbortControllerRef.current = null;
      setGenerating(false);
      setFlashcardsLoading(false);
      setTestLoading(false);
      oralRecognitionActiveRef.current = false;
      try { oralRecognitionRef.current?.abort(); } catch { }
      window.speechSynthesis?.cancel();
      setOralExam((previous) => ({ ...previous, active: false, listening: false, status: "idle" }));

      // Invalidate any analysis currently running for the removed selection.
      materialRequestIdRef.current += 1;
      setProcessing(false);
      setFiles([]);
      setFile(null);
      setProcessedMaterialText("");
      setMaterialReady(false);
      setResult("");
      setResultLanguage("");
      setFlashcards([]);
      setFlashcardIndex(0);
      setFlashcardFlipped(false);
      setChatMessages([]);
      setChatQuestion("");
      return;
    }

    await processFiles(remainingFiles, { replace: true });
  };

  // Keep the single-file helper for the camera workflow.
  const processFile = async (selectedFile) => {
    if (!selectedFile) {
      return;
    }

    await processFiles([selectedFile]);
  };

  // ========================================================
  // CAMERA CAPTURE
  // ========================================================

  const handleCameraCapture = (event) => {
    const selectedFile =
      event.target.files?.[0];

    if (!selectedFile) {
      return;
    }

    setText("");

    processFile(selectedFile);

    event.target.value = "";
  };

  // ========================================================
  // OPEN CAMERA
  // ========================================================

  const openCamera = () => {
    if (processing) {
      return;
    }

    cameraInputRef.current?.click();
  };

  // ========================================================
  // FILE SELECTION
  // ========================================================

  const handleFileChange = (event) => {
    const selectedFiles = Array.from(
      event.target.files || []
    );

    if (!selectedFiles.length) {
      return;
    }

    setText("");

    processFiles(selectedFiles);

    // Allow selecting the same files again later.
    event.target.value = "";
  };

  // Drag-and-drop uses the same processing pipeline as the file picker.
  const handleUploadDragOver = (event) => {
    event.preventDefault();
    event.stopPropagation();
    if (!processing) {
      event.dataTransfer.dropEffect = "copy";
      setIsDraggingFiles(true);
    } else {
      event.dataTransfer.dropEffect = "none";
    }
  };

  const handleUploadDragLeave = (event) => {
    event.preventDefault();
    event.stopPropagation();
    // Ignore transitions between children inside the upload drop zone.
    if (!event.currentTarget.contains(event.relatedTarget)) {
      setIsDraggingFiles(false);
    }
  };

  const handleUploadDrop = (event) => {
    event.preventDefault();
    event.stopPropagation();
    setIsDraggingFiles(false);

    if (processing) return;

    const droppedFiles = Array.from(event.dataTransfer?.files || []);
    if (!droppedFiles.length) return;

    const allowedFile = /\.(pdf|docx|pptx|png|jpe?g|webp|heic|heif)$/i;
    const validFiles = droppedFiles.filter((droppedFile) => allowedFile.test(droppedFile.name));
    const rejectedCount = droppedFiles.length - validFiles.length;

    if (rejectedCount > 0) {
      alert("Some files were skipped. Supported formats: PDF, DOCX, PPTX, JPG, PNG, WEBP, HEIC and HEIF.");
    }
    if (!validFiles.length) return;

    setText("");
    processFiles(validFiles);
  };

  // Drag and drop for the transcribe card - same flow as the file picker.
  const handleTranscriptionDragOver = (event) => {
    event.preventDefault();
    event.stopPropagation();
    if (transcriptionLoading) {
      event.dataTransfer.dropEffect = "none";
      return;
    }
    const hasFiles = Array.from(event.dataTransfer?.types || []).includes("Files");
    if (!hasFiles) return;
    event.dataTransfer.dropEffect = "copy";
    setIsDraggingTranscription(true);
  };

  const handleTranscriptionDragLeave = (event) => {
    event.preventDefault();
    event.stopPropagation();
    // Ignore transitions between children inside the drop zone.
    if (!event.currentTarget.contains(event.relatedTarget)) {
      setIsDraggingTranscription(false);
    }
  };

  const handleTranscriptionDrop = (event) => {
    event.preventDefault();
    event.stopPropagation();
    setIsDraggingTranscription(false);
    if (transcriptionLoading) return;
    const droppedFile = event.dataTransfer?.files?.[0];
    if (!droppedFile) return;
    acceptTranscriptionFile(droppedFile);
  };

  // ========================================================
  // LECTURE TRANSCRIPTION
  // ========================================================

  // Shared by the file picker and drag and drop: same validation, same
  // errors, same 100MB limit. Returns true when the file was accepted.
  const acceptTranscriptionFile = (selectedFile) => {
    if (!/\.(mp3|mp4|mpeg|mpga|m4a|wav|webm|ogg|flac)$/i.test(selectedFile.name)) {
      setTranscriptionFile(null);
      setTranscriptionError("Choose an MP3, MP4, MPEG, M4A, WAV, WebM, OGG or FLAC file.");
      return false;
    }
    if (selectedFile.size > MAX_TRANSCRIPTION_FILE_SIZE) {
      setTranscriptionFile(null);
      setTranscriptionError("The maximum supported audio/video file size is 100 MB. Please choose a smaller or compressed file.");
      return false;
    }

    setTranscriptionFile(selectedFile);
    setTranscriptionText("");
    setTranscriptionLanguage("");
    setTranscriptionError("");
    setTranscriptionNotice("");
    setTranscriptionProgress("");
    return true;
  };

  const handleTranscriptionFileChange = (event) => {
    const selectedFile = event.target.files?.[0];
    if (!selectedFile) return;
    acceptTranscriptionFile(selectedFile);
    event.target.value = "";
  };

  const transcribeLecture = async () => {
    if (!transcriptionFile) {
      setTranscriptionError("Please choose an audio or video file first.");
      return;
    }
    setTranscriptionLoading(true);
    setTranscriptionError("");
    setTranscriptionNotice("");
    setTranscriptionText("");
    setTranscriptionLanguage("");
    setTranscriptionProgress("");

    try {
      let data;
      const forcedLanguage =
        transcriptionSourceLanguage && transcriptionSourceLanguage !== "auto"
          ? transcriptionSourceLanguage
          : "";

      if (transcriptionFile.size <= DIRECT_UPLOAD_LIMIT) {
        const formData = new FormData();
        formData.append("file", transcriptionFile);
        if (forcedLanguage) {
          formData.append("language", forcedLanguage);
        }
        data = await apiRequest("/api/transcribe", {
          method: "POST",
          body: formData,
        });
      } else {
        // Files over 4 MB: decode in the browser and upload small WAV
        // segments that stay under Vercel's 4.5 MB request-body limit.
        // This allows recordings up to 100 MB without sending the original
        // large file as one request.
        data = await transcribeFileInSegments(transcriptionFile, (part, total) => {
          setTranscriptionProgress(`Transcribing part ${part} of ${total}…`);
        }, forcedLanguage);
      }

      setTranscriptionText(data.transcript || "");
      setTranscriptionLanguage(data.language || "unknown");
      setTranscriptionNotice("Transcription completed.");
      if (data.transcript?.trim()) {
        await saveGeneratedHistory({
          title: `${transcriptionFile.name.replace(/\.[^.]+$/, "")} Transcript`,
          type: "Transcription",
          kind: "transcription",
          content: { kind: "transcription", text: data.transcript.trim() },
          sourceFiles: [transcriptionFile.name],
          language: data.language || transcriptionSourceLanguage || "unknown",
          contentMode: "transcription",
        });
      }
    } catch (error) {
      console.error("Lecture transcription error:", error);
      setTranscriptionError(error.message || "Could not transcribe this lecture. Please try again.");
    } finally {
      setTranscriptionLoading(false);
      setTranscriptionProgress("");
    }
  };

  const copyTranscription = async () => {
    if (!transcriptionText) return;
    try {
      await navigator.clipboard.writeText(transcriptionText);
      setTranscriptionNotice("Transcript copied.");
      setTranscriptionError("");
    } catch {
      setTranscriptionError("Copy transcript manually.");
    }
  };

  const downloadTranscription = () => {
    if (!transcriptionText) return;
    const blob = new Blob([transcriptionText], { type: "text/plain;charset=utf-8" });
    const url = URL.createObjectURL(blob);
    const anchor = document.createElement("a");
    const baseName = (transcriptionFile?.name || "lecture-transcript").replace(/\.[^.]+$/, "");
    anchor.href = url;
    anchor.download = `${baseName}-transcript.txt`;
    document.body.appendChild(anchor);
    anchor.click();
    anchor.remove();
    URL.revokeObjectURL(url);
  };

  // ========================================================
  // PROCESS PASTED TEXT
  // ========================================================

  const processPastedText = async () => {
    const pastedText = text.trim();
    if (!pastedText) {
      alert("Please paste your study material first.");
      return false;
    }

    setResult("");
    setResultLanguage("");
    setFlashcards([]);
    setFlashcardIndex(0);
    setFlashcardFlipped(false);
    setChatMessages([]);
    setChatQuestion("");
    stopSpeech();

    // Pasted text needs no server analysis: generation endpoints already
    // chunk, language-detect and retrieve from materialText. Keeping this
    // local makes it instant and avoids spending an AI quota call before
    // the actual generation.
    setProcessedMaterialText(pastedText.slice(0, 120000));
    setMaterialReady(true);
    setProcessing(false);
    return true;
  };

  // ========================================================
  // GENERATE FLASHCARDS
  // ========================================================

  const handleGenerateFlashcards = async () => {
    const fb = await getFirebase();
    if (processing) { alert("Your study material is still processing. Please wait."); return; }
    if (!getCurrentMaterialText()) { alert("Please upload or paste study material first."); return; }
    generationAbortControllerRef.current?.abort();
    const generationController = new AbortController();
    generationAbortControllerRef.current = generationController;
    setFlashcardsLoading(true);
    setResult("");
    setResultSaved(false);
    setFlashcardsSaved(false);
    setAiDetectionReport(null);
    setAiDetectionSaved(false);

    stopSpeech();

    try {
      let ready = materialReady;

      // Automatically process pasted text
      if (!ready && text.trim()) {
        const processed = await processPastedText();

        if (!processed) {
          setFlashcardsLoading(false);
          return;
        }

        ready = true;
      }

      if (!ready && !file && !text.trim()) {
        alert(
          "Please upload document(s)/image(s) or paste your study content."
        );

        setFlashcardsLoading(false);
        return;
      }

      const data = await apiRequest(
        "/api/flashcards",
        {
          method: "POST",
          body: JSON.stringify({
            count: 10,
            materialText: getCurrentMaterialText(),
          }),
          signal: generationController.signal,
        }
      );

      if (generationController.signal.aborted) return;
      if (!data.success || !Array.isArray(data.cards)) {
        throw new Error(
          data.error || "Could not generate flashcards."
        );
      }

      setFlashcards(data.cards);
      setFlashcardIndex(0);
      setFlashcardFlipped(false);

      // Count the generated flashcards for the current user (a stat,
      // not history — the sets themselves are saved only via Save).
      if (user?.uid) {
        const createdCount = data.cards.length;
        const userRef = fb.doc(fb.db, "users", user.uid);

        await fb.setDoc(
          userRef,
          {
            flashcardsCreated: fb.increment(createdCount),
            updatedAt: fb.serverTimestamp(),
          },
          { merge: true }
        );

        setDashboardStats((previous) => ({
          ...previous,
          flashcardsCreated: previous.flashcardsCreated + createdCount,
        }));

      }

      setTimeout(() => {
        document
          .getElementById("flashcards-section")
          ?.scrollIntoView({
            behavior: "smooth",
            block: "start",
          });
      }, 100);

    } catch (error) {
      if (error.name !== "AbortError") {
        console.error("Flashcards error:", error);
        alert(error.message || "Could not generate flashcards.");
      }
    } finally {
      if (generationAbortControllerRef.current === generationController) {
        generationAbortControllerRef.current = null;
      }
      setFlashcardsLoading(false);
    }
  };

  // ========================================================
  // MIND MAP
  // ========================================================

  // Download the mind map as a PNG. The map is exported fully
  // expanded (every branch open) at 2x scale, whatever is collapsed
  // on screen — the export lives in MindMap.jsx and leaves the
  // visible map exactly as it was.
  const handleDownloadMindmapPng = async () => {
    if (mindmapDownloading || !mindmapDownloadRef.current) return;
    setMindmapDownloading(true);
    try {
      const slug = (mindmap?.topic || "mindmap")
        .toLowerCase()
        .replace(/[^a-z0-9]+/g, "-")
        .replace(/^-+|-+$/g, "");
      await mindmapDownloadRef.current.downloadPng(
        `mindmap-${slug || "map"}.png`
      );
    } catch (error) {
      console.error("Mind map PNG download failed:", error);
      alert("Could not download the mind map PNG. Please try again.");
    } finally {
      setMindmapDownloading(false);
    }
  };

  const handleGenerateMindmap = async () => {
    if (processing) { alert("Your study material is still processing. Please wait."); return; }
    if (!getCurrentMaterialText()) { alert("Please upload or paste study material first."); return; }
    generationAbortControllerRef.current?.abort();
    const generationController = new AbortController();
    generationAbortControllerRef.current = generationController;
    setMindmapLoading(true);
    setMindmap(null);
    setResult("");
    setResultSaved(false);
    setAiDetectionReport(null);
    setAiDetectionSaved(false);

    stopSpeech();

    try {
      let ready = materialReady;

      // Automatically process pasted text
      if (!ready && text.trim()) {
        const processed = await processPastedText();

        if (!processed) {
          setMindmapLoading(false);
          return;
        }

        ready = true;
      }

      if (!ready && !file && !text.trim()) {
        alert(
          "Please upload document(s)/image(s) or paste your study content."
        );

        setMindmapLoading(false);
        return;
      }

      const data = await apiRequest(
        "/api/mindmap",
        {
          method: "POST",
          body: JSON.stringify({
            materialText: getCurrentMaterialText(),
          }),
          signal: generationController.signal,
        }
      );

      if (generationController.signal.aborted) return;
      if (!data.success || !data.mindmap?.topic) {
        throw new Error(
          data.error || "Could not generate the mind map."
        );
      }

      setMindmap(data.mindmap);

      setTimeout(() => {
        document
          .getElementById("mindmap-section")
          ?.scrollIntoView({
            behavior: "smooth",
            block: "start",
          });
      }, 100);

    } catch (error) {
      if (error.name !== "AbortError") {
        console.error("Mind map error:", error);
        alert(error.message || "Could not generate the mind map.");
      }
    } finally {
      if (generationAbortControllerRef.current === generationController) {
        generationAbortControllerRef.current = null;
      }
      setMindmapLoading(false);
    }
  };

  const handleNextFlashcard = () => {
    setFlashcardFlipped(false);

    setFlashcardIndex((previous) =>
      Math.min(
        previous + 1,
        flashcards.length - 1
      )
    );
  };

  const handlePreviousFlashcard = () => {
    setFlashcardFlipped(false);

    setFlashcardIndex((previous) =>
      Math.max(previous - 1, 0)
    );
  };

  const handleFlipFlashcard = () => {
    setFlashcardFlipped((previous) => !previous);
  };

  // ========================================================
  // TEST CONCEPTS
  // ========================================================

  const formatTestTime = (seconds) => {
    const minutes = Math.floor(seconds / 60);
    const remainingSeconds = seconds % 60;
    return `${String(minutes).padStart(2, "0")}:${String(remainingSeconds).padStart(2, "0")}`;
  };

  const calculateTestScore = () => {
    return testQuestions.reduce((score, question, index) => {
      return score + (testAnswers[index] === question.answer ? 1 : 0);
    }, 0);
  };

  const finishTest = async () => {
    const fb = await getFirebase();
    // Prevent duplicate counting from rapid clicks or timer/submission overlap.
    if (testFinished || testSubmissionRecordedRef.current) {
      return;
    }

    testSubmissionRecordedRef.current = true;

    const score = calculateTestScore();
    const totalQuestions = testQuestions.length;
    const percentage =
      totalQuestions > 0
        ? Math.round((score / totalQuestions) * 100)
        : 0;

    setTestScore(score);
    setTestFinished(true);
    setTestStarted(false);
    setTestIndex(0);

    if (user?.uid && totalQuestions > 0) {
      try {
        const userRef = fb.doc(fb.db, "users", user.uid);

        await fb.setDoc(
          userRef,
          {
            completedQuizzes: fb.increment(1),
            totalQuizScore: fb.increment(percentage),
            updatedAt: fb.serverTimestamp(),
          },
          { merge: true }
        );

        setDashboardStats((previous) => {
          const completedQuizzes = previous.completedQuizzes + 1;
          const totalQuizScore = previous.totalQuizScore + percentage;

          return {
            ...previous,
            completedQuizzes,
            totalQuizScore,
            averageQuizScore: Math.round(
              totalQuizScore / completedQuizzes
            ),
          };
        });
      } catch (error) {
        console.error("Could not save quiz statistics:", error);
      }
    }
  };

  const handleGenerateTest = async () => {
    if (processing) { alert("Your study material is still processing. Please wait."); return; }
    if (!getCurrentMaterialText() && !text.trim()) { alert("Please upload or paste study material first."); return; }
    generationAbortControllerRef.current?.abort();
    const generationController = new AbortController();
    generationAbortControllerRef.current = generationController;
    setTestLoading(true);
    setResult("");
    setResultSaved(false);
    setTestSaved(false);
    setAiDetectionReport(null);
    setAiDetectionSaved(false);
    stopSpeech();

    try {
      let ready = materialReady;

      if (!ready && text.trim()) {
        const processed = await processPastedText();
        if (!processed) return;
        ready = true;
      }

      if (!ready && files.length === 0 && !file && !text.trim()) {
        alert("Please upload study material or paste your content first.");
        return;
      }

      const data = await apiRequest("/api/test-concepts", {
        method: "POST",
        body: JSON.stringify({ count: 20, materialText: getCurrentMaterialText() }),
        signal: generationController.signal,
      });

      if (generationController.signal.aborted) return;
      if (!data.success || !Array.isArray(data.questions) || !data.questions.length) {
        throw new Error(data.error || "Could not generate the test. Please try again.");
      }

      // Validate and normalize the API payload before rendering. This prevents
      // one malformed provider item from breaking the entire test UI.
      const normalizedQuestions = data.questions
        .map((item) => {
          if (!item || typeof item !== "object") return null;
          const question = String(item.question || item.prompt || "").trim();
          const rawOptions = item.options || item.choices;
          if (!question || !Array.isArray(rawOptions) || rawOptions.length !== 4) return null;
          const options = rawOptions.map((option) =>
            String(
              option && typeof option === "object"
                ? option.text || option.value || ""
                : option ?? ""
            ).trim()
          );
          if (options.some((option) => !option) || new Set(options).size !== 4) return null;

          let answer = String(
            item.answer || item.correct_answer || item.correct || ""
          ).trim();
          if (/^[A-D]$/i.test(answer)) {
            answer = options[answer.toUpperCase().charCodeAt(0) - 65];
          }
          if (!options.includes(answer)) return null;
          return { question, options, answer };
        })
        .filter(Boolean);

      if (normalizedQuestions.length < 5) {
        throw new Error("The generated test response was incomplete. Please generate the test again.");
      }

      setTestQuestions(normalizedQuestions);
      setTestAnswers({});
      setTestIndex(0);
      setTestScore(0);
      setTestFinished(false);
      testSubmissionRecordedRef.current = false;
      setTestTotalSeconds(normalizedQuestions.length * 60);
      setTestTimeLeft(normalizedQuestions.length * 60);
      setTestStarted(false);

      setTimeout(() => {
        document.getElementById("test-concepts-section")?.scrollIntoView({
          behavior: "smooth",
          block: "start",
        });
      }, 100);
    } catch (error) {
      if (error.name !== "AbortError") {
        console.error("Test concepts error:", error);
        alert(error.message || "Could not generate the test.");
      }
    } finally {
      if (generationAbortControllerRef.current === generationController) {
        generationAbortControllerRef.current = null;
      }
      setTestLoading(false);
    }
  };

  const startTest = () => {
    setTestAnswers({});
    setTestIndex(0);
    setTestScore(0);
    setTestFinished(false);
    testSubmissionRecordedRef.current = false;
    setTestTimeLeft(testTotalSeconds);
    setTestStarted(true);
  };

  const selectTestAnswer = (option) => {
    if (testFinished || !testStarted) return;
    setTestAnswers((previous) => ({
      ...previous,
      [testIndex]: option,
    }));
  };

  const nextTestQuestion = () => {
    if (testIndex >= testQuestions.length - 1) {
      finishTest();
      return;
    }
    setTestIndex((previous) => previous + 1);
  };

  // ========================================================
  // AI ORAL EXAM
  // ========================================================

  const oralSpeechLang = (language) =>
    language === "urdu" ? "ur-PK" :
      language === "arabic" ? "ar-SA" : "en-US";

  const speakOralText = (value, language, onDone) => {
    if (!("speechSynthesis" in window)) {
      onDone?.();
      return;
    }
    window.speechSynthesis.cancel();
    const utterance = new SpeechSynthesisUtterance(value);
    utterance.lang = oralSpeechLang(language);
    utterance.rate = 0.92;
    utterance.onend = () => onDone?.();
    utterance.onerror = () => onDone?.();
    window.speechSynthesis.speak(utterance);
  };

  const startOralListening = () => {
    const Recognition = window.SpeechRecognition || window.webkitSpeechRecognition;
    if (!Recognition) {
      setOralExam(p => ({ ...p, supported: false, status: "unsupported" }));
      setOralUnsupported(true);
      return;
    }
    if (!oralExam.active || !oralExam.sessionId || oralRecognitionActiveRef.current) return;
    try {
      const recognition = new Recognition();
      recognition.lang = oralSpeechLang(oralExam.language);
      recognition.interimResults = false;
      recognition.continuous = false;
      recognition.maxAlternatives = 1;
      oralRecognitionRef.current = recognition;
      oralRecognitionActiveRef.current = true;
      setOralExam(p => ({ ...p, listening: true, status: "listening", feedback: "" }));

      recognition.onresult = async (event) => {
        const answer = event.results?.[0]?.[0]?.transcript?.trim();
        oralRecognitionActiveRef.current = false;
        if (!answer) {
          setOralExam(p => ({ ...p, listening: false, status: "waiting" }));
          return;
        }
        setOralExam(p => ({ ...p, listening: false, status: "evaluating" }));
        try {
          const data = await apiRequest("/api/oral-exam", {
            method: "POST",
            body: JSON.stringify({ action: "evaluate", session_id: oralExam.sessionId, answer, materialText: getCurrentMaterialText() })
          });
          if (!data.success) throw new Error(data.error || "Could not evaluate your answer.");
          setOralExam(p => ({
            ...p,
            question: data.next_question || "",
            questionNumber: data.question_number || p.questionNumber,
            totalQuestions: data.total_questions || p.totalQuestions,
            score: typeof data.score === "number" ? data.score : p.score,
            feedback: data.feedback || "",
            status: data.completed ? "completed" : "feedback",
            active: !data.completed
          }));
          if (data.completed) {
            speakOralText(data.final_message || `Oral test complete. Your score is ${data.score} out of ${data.total_questions}.`, oralExam.language);
            return;
          }
          speakOralText(data.feedback || "Your answer has been evaluated.", oralExam.language, () => {
            setTimeout(() => speakOralText(data.next_question, oralExam.language, () => setTimeout(startOralListening, 350)), 500);
          });
        } catch (error) {
          console.error("Oral exam evaluation error:", error);
          setOralExam(p => ({ ...p, listening: false, status: "error" }));
          alert(error.message || "Could not evaluate your spoken answer.");
        }
      };
      recognition.onerror = (event) => {
        oralRecognitionActiveRef.current = false;
        if (["aborted", "no-speech"].includes(event.error)) {
          setOralExam(p => ({ ...p, listening: false, status: "waiting" }));
          return;
        }
        setOralExam(p => ({ ...p, listening: false, status: "error" }));
      };
      recognition.onend = () => {
        oralRecognitionActiveRef.current = false;
        setOralExam(p => ({ ...p, listening: false }));
      };
      recognition.start();
    } catch (error) {
      oralRecognitionActiveRef.current = false;
      setOralExam(p => ({ ...p, listening: false, status: "error" }));
    }
  };

  const handleStartOralExam = async () => {
    generationAbortControllerRef.current?.abort();
    const generationController = new AbortController();
    generationAbortControllerRef.current = generationController;
    setGenerating(true);
    setResult("");
    stopSpeech();
    const Recognition = window.SpeechRecognition || window.webkitSpeechRecognition;
    if (!Recognition) {
      setGenerating(false);
      setOralUnsupported(true);
      return;
    }
    try {
      let ready = materialReady;
      if (!ready && text.trim()) {
        const processed = await processPastedText();
        if (!processed) return;
        ready = true;
      }
      if (!ready && files.length === 0 && !file && !text.trim()) {
        alert("Please upload study material or paste your content first.");
        return;
      }
      const data = await apiRequest("/api/oral-exam", { method: "POST", body: JSON.stringify({ action: "start", materialText: getCurrentMaterialText() }), signal: generationController.signal });
      if (generationController.signal.aborted) return;
      if (!data.success) throw new Error(data.error || "Could not start the oral test.");
      setOralExam({ active: true, sessionId: data.session_id, question: data.question, questionNumber: data.question_number || 1, totalQuestions: data.total_questions || 10, language: data.language || "english", status: "asking", feedback: "", score: 0, listening: false, supported: true });
      setTimeout(() => document.getElementById("oral-exam-section")?.scrollIntoView({ behavior: "smooth", block: "start" }), 100);
      speakOralText(data.question, data.language || "english", () => setTimeout(startOralListening, 450));
    } catch (error) {
      if (error.name !== "AbortError") {
        console.error("Oral exam start error:", error);
        alert(error.message || "Could not start the oral test.");
      }
    } finally {
      if (generationAbortControllerRef.current === generationController) {
        generationAbortControllerRef.current = null;
      }
      setGenerating(false);
    }
  };

  const handleRepeatOralQuestion = () => {
    if (!oralExam.active || !oralExam.question || oralExam.listening) return;
    speakOralText(oralExam.question, oralExam.language, () => setTimeout(startOralListening, 350));
  };

  const handleStopOralExam = () => {
    oralRecognitionActiveRef.current = false;
    try { oralRecognitionRef.current?.abort(); } catch { }
    window.speechSynthesis?.cancel();
    setOralExam(p => ({ ...p, active: false, listening: false, status: "idle" }));
  };

  // ========================================================
  // GENERATE RESULT
  // ========================================================

  const handleGenerate = async (quizCounts) => {
    // Only a real { mcqCount, shortCount } object counts as supplied
    // counts. React passes the click event when a handler is wired as
    // onClick={handleGenerate}, and that truthy event used to skip the
    // quiz question-count picker entirely (the modal never opened and
    // the quiz generated straight away with default counts).
    const counts =
      quizCounts &&
        typeof quizCounts.mcqCount === "number" &&
        typeof quizCounts.shortCount === "number"
        ? quizCounts
        : undefined;

    if (mode === "flashcards") {
      await handleGenerateFlashcards();
      return;
    }

    if (mode === "test") {
      await handleGenerateTest();
      return;
    }

    if (mode === "mindmap") {
      await handleGenerateMindmap();
      return;
    }

    if (mode === "ai-detector") {
      await handleCheckAIDetection();
      return;
    }

    if (mode === "oral") {
      await handleStartOralExam();
      return;
    }

    // Quiz mode: ask how many MCQs and short-answer questions
    // before generating. The picker supplies the counts on the
    // second call; Cancel just closes it without generating.
    if (mode === "quiz" && !counts) {
      if (processing) {
        alert("Your material is still processing. Please wait until processing finishes.");
        return;
      }

      const hasMaterial =
        materialReady || files.length > 0 || Boolean(file) || text.trim();

      if (!hasMaterial) {
        alert(
          "Please upload document(s)/image(s) or paste your study content."
        );
        return;
      }

      setQuizOptionsOpen(true);
      return;
    }

    if (processing) {
      alert("Your material is still processing. Please wait until processing finishes.");
      return;
    }

    generationAbortControllerRef.current?.abort();
    const generationController = new AbortController();
    generationAbortControllerRef.current = generationController;
    setGenerating(true);
    setResult("");
    setResultSaved(false);
    setAiDetectionReport(null);
    setAiDetectionSaved(false);

    stopSpeech();

    setTimeout(() => {
      document
        .getElementById("result-section")
        ?.scrollIntoView({ behavior: "smooth", block: "start" });
    }, 100);

    try {
      let ready = materialReady || files.length > 0 || Boolean(file);

      // Automatically process pasted text
      if (!ready && text.trim()) {
        const processed =
          await processPastedText();

        if (!processed) {
          setGenerating(false);
          return;
        }

        ready = true;
      }

      // No material
      if (
        !ready &&
        !file &&
        !text.trim()
      ) {
        alert(
          "Please upload document(s)/image(s) or paste your study content."
        );

        setGenerating(false);

        return;
      }

      // Generate result — stream tokens progressively so the answer
      // appears as it is written instead of after the whole call.
      // If the stream cannot start, fall back to the non-streaming
      // endpoint. A stream that already delivered tokens never falls
      // back — retrying it would spend a second quota unit for the
      // same generation.
      const generateBody = JSON.stringify({
        mode: mode,
        materialText: processedMaterialText || (text.trim() ? text.trim() : ""),
        ...(mode === "quiz" && counts
          ? { mcq_count: counts.mcqCount, short_count: counts.shortCount }
          : {}),
      });

      let data;
      try {
        data = await apiRequestStream(
          "/api/generate-stream",
          {
            method: "POST",
            body: generateBody,
            signal: generationController.signal,
          },
          {
            onToken: (tokenText) => setResult((prev) => prev + tokenText),
            onRestart: () => setResult(""),
          }
        );
      } catch (streamError) {
        if (
          streamError?.name === "AbortError" ||
          generationController.signal.aborted
        ) {
          throw streamError;
        }
        if (!streamError?.canFallback) {
          throw streamError;
        }
        data = await apiRequest(
          "/api/generate",
          {
            method: "POST",
            body: generateBody,
            signal: generationController.signal,
          }
        );
      }

      if (generationController.signal.aborted) return;
      if (!data.success) {
        throw new Error(
          data.error ||
          "Could not generate the result."
        );
      }

      setResult(
        data.result || ""
      );

      setResultLanguage(
        data.language || "english"
      );

      setTimeout(() => {
        document
          .getElementById(
            "result-section"
          )
          ?.scrollIntoView({
            behavior: "smooth",
            block: "start",
          });
      }, 100);

    } catch (error) {
      if (error.name !== "AbortError") {
        console.error("Generate error:", error);
        alert(error.message || "Could not generate the result.");
      }
    } finally {
      if (generationAbortControllerRef.current === generationController) {
        generationAbortControllerRef.current = null;
      }
      setGenerating(false);
    }
  };

  // ========================================================
  // SHARE RESULT
  // ========================================================

  const handleShareResult = async () => {
    const fb = await getFirebase();
    if (!result?.trim()) return;
    try {
      const shareId = (window.crypto?.randomUUID?.() || `${Date.now()}-${Math.random().toString(36).slice(2)}`).replace(/[^a-zA-Z0-9-]/g, "");
      await fb.setDoc(fb.doc(fb.db, "sharedResults", shareId), {
        result,
        mode,
        language: resultLanguage || "english",
        title: resultTitleForMode(mode),
        createdAt: fb.serverTimestamp(),
      });
      const shareUrl = `${window.location.origin}${window.location.pathname}?shared=${encodeURIComponent(shareId)}`;
      await navigator.clipboard.writeText(shareUrl);
      alert("Share link copied.");
    } catch (error) {
      console.error("Share result error:", error);
      alert("Could not create the share link. Check your Firestore rules and clipboard permissions.");
    }
  };

  // ========================================================
  // COPY RESULT
  // ========================================================

  const handleCopy = async () => {
    if (!result) {
      return;
    }

    try {
      await navigator.clipboard.writeText(
        result
      );

      alert(
        "Result copied to clipboard!"
      );

    } catch (error) {
      console.error(error);

      alert(
        "Could not copy the result."
      );
    }
  };

  // ========================================================
  // DOWNLOAD PDF
  // ========================================================

  const handleDownloadPDF = async () => {
    const fb = await getFirebase();
    if (!result) {
      return;
    }

    try {
      // Same auth contract as apiRequest: attach the Firebase ID token
      // when signed in; without one the backend answers 401.
      let pdfAuthToken = null;
      try {
        const currentUser = fb.auth?.currentUser;
        if (currentUser) {
          pdfAuthToken = await fb.getIdToken(currentUser);
        }
      } catch {
        pdfAuthToken = null;
      }

      const response = await fetch(
        `${API_BASE_URL}/api/generate-pdf`,
        {
          method: "POST",

          headers: {
            "Content-Type":
              "application/json",

            ...(pdfAuthToken
              ? { Authorization: `Bearer ${pdfAuthToken}` }
              : {}),
          },

          body: JSON.stringify({
            result: result,
            mode: mode,
            language: resultLanguage,
          }),
        }
      );

      if (response.status === 401) {
        throw new Error(
          "Please sign in to continue. Your session may have expired — sign in again and try once more."
        );
      }

      if (!response.ok) {
        let errorMessage =
          "Could not generate PDF.";

        try {
          const data =
            await response.json();

          errorMessage =
            data.error ||
            data.message ||
            errorMessage;
        } catch {
          // Server did not return JSON
        }

        throw new Error(
          errorMessage
        );
      }

      const blob =
        await response.blob();

      const url =
        window.URL.createObjectURL(
          blob
        );

      const link =
        document.createElement("a");

      link.href = url;

      link.download =
        `StudyQue ${mode}.pdf`;

      document.body.appendChild(
        link
      );

      link.click();

      link.remove();

      window.URL.revokeObjectURL(
        url
      );

    } catch (error) {
      console.error(
        "PDF error:",
        error
      );

      alert(
        error.message ||
        "Could not download the PDF."
      );
    }
  };

  // ========================================================
  // DOWNLOAD SHARED RESULT AS PDF (no sign-in required)
  // ========================================================
  // Shared links are public: anyone with the link can open the result,
  // so downloading it must NOT call the protected backend generate-pdf
  // endpoint (that answers 401 without a token). This builds the PDF
  // client-side with html2pdf.js from the result already on the page —
  // zero network calls, zero auth. The brand header uses the embedded
  // PNG logo (see src/logoPng.js) because html2canvas mangles SVG <img>.

  const handleDownloadSharedPDF = async () => {
    if (!result) {
      return;
    }
    try {
      const html2pdfModule = await import("html2pdf.js");
      const html2pdf = html2pdfModule.default || html2pdfModule;
      const wrapper = document.createElement("div");
      wrapper.style.cssText = "font-family: Arial, sans-serif; color: #172033; background: #fff; padding: 24px; width: 720px; box-sizing: border-box;";

      const brandHeader = document.createElement("div");
      brandHeader.style.cssText = "display: flex; align-items: center; justify-content: center; gap: 12px; margin-bottom: 18px; width: 100%;";
      const logo = document.createElement("img");
      logo.src = LOGO_PNG_DATA_URI;
      logo.alt = "StudyQue Logo";
      logo.style.cssText = "width: 48px; height: 48px; object-fit: contain;";
      const heading = document.createElement("h1");
      heading.textContent = "StudyQue";
      heading.style.cssText = "font-size: 28px; font-weight: 700; margin: 0; color: #0511b3;";
      brandHeader.appendChild(logo);
      brandHeader.appendChild(heading);
      wrapper.appendChild(brandHeader);

      try {
        await logo.decode();
      } catch (error) {
        console.warn("Could not load StudyQue logo:", error);
      }

      const sharedCreatedAt = sharedPublicData?.createdAt;
      const sharedDate = sharedCreatedAt?.toDate
        ? sharedCreatedAt.toDate()
        : new Date(Number(sharedCreatedAt || Date.now()));
      const metadata = document.createElement("p");
      metadata.textContent = `${sharedPublicData?.title || resultTitleForMode(mode)} • ${sharedDate.toLocaleString()} • Shared using StudyQue`;
      metadata.style.cssText = "font-size: 13px; color: #5b6475; border-bottom: 1px solid #dce3ef; padding-bottom: 12px; margin-bottom: 18px;";
      wrapper.appendChild(metadata);

      const body = document.createElement("div");
      body.dir = /[\u0600-\u06ff]/.test(result) ? "auto" : "ltr";
      body.style.cssText = "font-size: 12px; line-height: 1.7; overflow-wrap: anywhere;";
      // Round 101: headings bold in the PDF too — same rule as the
      // on-screen renderer (isResultHeadingLine), one <p> per line.
      const sharedLines = result.split("\n");
      sharedLines.forEach((line, lineIndex) => {
        const p = document.createElement("p");
        p.style.cssText = "margin: 0 0 8px;";
        const hasFollowing = sharedLines.slice(lineIndex + 1).some((later) => later.trim() !== "");
        if (isResultHeadingLine(line, hasFollowing)) {
          const strong = document.createElement("strong");
          strong.textContent = line;
          p.appendChild(strong);
        } else {
          p.textContent = line || "\u00A0";
        }
        body.appendChild(p);
      });
      wrapper.appendChild(body);

      const fileTitle = (sharedPublicData?.title || mode || "Shared Result").replace(/[^a-z0-9-_ ]+/gi, "").trim() || "Shared Result";
      await html2pdf().set({
        margin: [10, 10, 12, 10],
        filename: `StudyQue ${fileTitle}`,
        image: { type: "jpeg", quality: 0.96 },
        html2canvas: { scale: 2, useCORS: true, backgroundColor: "#ffffff" },
        jsPDF: { unit: "mm", format: "a4", orientation: "portrait" },
        pagebreak: { mode: ["css", "legacy"] },
      }).from(wrapper).save();
    } catch (error) {
      console.error("Shared PDF download failed:", error);
      alert("Could not create the PDF. Please try again.");
    }
  };

  // ========================================================
  // READ RESULT ALOUD
  // ========================================================

  const handleReadAloud = () => {
    if (!result) {
      return;
    }

    if (
      !("speechSynthesis" in window)
    ) {
      alert(
        "Text-to-Speech is not supported in this browser."
      );

      return;
    }

    if (isSpeaking) {
      stopSpeech();
      return;
    }

    window.speechSynthesis.cancel();

    const utterance =
      new SpeechSynthesisUtterance(
        result
      );

    // Select language
    if (
      resultLanguage === "arabic"
    ) {
      utterance.lang = "ar-SA";
    } else if (
      resultLanguage === "urdu"
    ) {
      utterance.lang = "ur-PK";
    } else {
      utterance.lang = "en-US";
    }

    const voices =
      window.speechSynthesis.getVoices();

    let languagePrefix = "en";

    if (
      resultLanguage === "arabic"
    ) {
      languagePrefix = "ar";
    } else if (
      resultLanguage === "urdu"
    ) {
      languagePrefix = "ur";
    }

    // Try female voice first
    const femaleVoice =
      voices.find((voice) => {
        const language =
          voice.lang?.toLowerCase() ||
          "";

        const name =
          voice.name?.toLowerCase() ||
          "";

        return (
          language.startsWith(
            languagePrefix
          ) &&
          (
            name.includes("female") ||
            name.includes("zira") ||
            name.includes("samantha") ||
            name.includes("susan") ||
            name.includes("hazel") ||
            name.includes("aria") ||
            name.includes("jenny")
          )
        );
      });

    // Otherwise use matching language voice
    const languageVoice =
      voices.find((voice) =>
        voice.lang
          ?.toLowerCase()
          .startsWith(
            languagePrefix
          )
      );

    if (femaleVoice) {
      utterance.voice =
        femaleVoice;
    } else if (languageVoice) {
      utterance.voice =
        languageVoice;
    }

    utterance.rate = 0.88;
    utterance.pitch = 1.15;
    utterance.volume = 1;

    utterance.onstart = () => {
      setIsSpeaking(true);
    };

    utterance.onend = () => {
      setIsSpeaking(false);
    };

    utterance.onerror = () => {
      setIsSpeaking(false);
    };

    window.speechSynthesis.speak(
      utterance
    );
  };

  // ========================================================
  // OPEN / CLOSE CHATBOT
  // ========================================================

  const toggleChat = () => {
    setChatOpen(
      (previous) => !previous
    );
  };

  // ========================================================
  // CHAT SUBMIT
  // ========================================================
  const trackFeatureUsage = async (featureName) => {
    const fb = await getFirebase();
    if (!user?.uid) return;

    try {
      await fb.setDoc(
        fb.doc(fb.db, "users", user.uid),
        {
          [`featureUsage.${featureName}`]: fb.increment(1),
          updatedAt: fb.serverTimestamp(),
        },
        { merge: true }
      );
    } catch (error) {
      console.error(
        `Could not save ${featureName} usage:`,
        error
      );
    }
  };
  const handleChatSubmit =
    async (event) => {
      event.preventDefault();

      const question =
        chatQuestion.trim();

      if (!question) {
        return;
      }

      // Make sure material exists
      let ready = materialReady;

      if (
        !ready &&
        text.trim()
      ) {
        const processed =
          await processPastedText();

        if (!processed) {
          return;
        }

        ready = true;
      }

      if (!ready) {
        setChatMessages(
          (previous) => [
            ...previous,

            {
              role: "assistant",

              content:
                "Please upload or paste your study material first.",
            },
          ]
        );

        return;
      }

      // Save user message
      const previousMessages =
        chatMessages;

      const newUserMessage = {
        role: "user",
        content: question,
      };

      setChatMessages(
        (previous) => [
          ...previous,
          newUserMessage,
        ]
      );

      setChatQuestion("");
      setChatLoading(true);

      try {
        // Only send recent messages
        const history =
          previousMessages
            .slice(-8)
            .map((message) => ({
              role: message.role,
              content: message.content,
            }));

        const data =
          await apiRequest(
            "/api/chat",
            {
              method: "POST",

              body: JSON.stringify({
                question:
                  question,

                history:
                  history,
                materialText: getCurrentMaterialText(),
              }),
            }
          );

        if (!data.success) {
          setChatMessages(
            (previous) => [
              ...previous,

              {
                role:
                  "assistant",

                content:
                  data.error ||
                  "Could not answer the question.",
              },
            ]
          );

          return;
        }

        setChatMessages(
          (previous) => [
            ...previous,

            {
              role:
                "assistant",

              content:
                data.answer ||
                "I could not generate an answer.",

              language:
                data.language ||
                "english",
            },
          ]
        );

      } catch (error) {
        console.error(
          "Chat error:",
          error
        );

        setChatMessages(
          (previous) => [
            ...previous,

            {
              role:
                "assistant",

              content:
                error.message ||
                "Could not connect to the AI chatbot.",
            },
          ]
        );

      } finally {
        setChatLoading(false);
      }
    };


  // ========================================================
  // USER RANK / LEVEL
  // ========================================================

  const RANK_LEVELS = [
    { level: 0, name: "Beginner", icon: "🔰", sessions: 0, materials: 0 },
    { level: 1, name: "Learner", icon: "📚", sessions: 50, materials: 50 },
    { level: 2, name: "Scholar", icon: "🧠", sessions: 150, materials: 100 },
    { level: 3, name: "Dedicated", icon: "🎯", sessions: 300, materials: 200 },
    { level: 4, name: "Expert", icon: "🔥", sessions: 500, materials: 350 },
    { level: 5, name: "Master", icon: "✨", sessions: 750, materials: 500 },
    { level: 6, name: "Grand Master", icon: "👑", sessions: 1000, materials: 750 },
    { level: 7, name: "Elite", icon: "💎", sessions: 1500, materials: 1000 },
    { level: 8, name: "Legend", icon: "⚡", sessions: 2500, materials: 1500 },
  ];

  const currentRank =
    [...RANK_LEVELS].reverse().find(
      (rank) =>
        dashboardStats.studySessions >= rank.sessions &&
        dashboardStats.totalMaterials >= rank.materials
    ) || RANK_LEVELS[0];

  const nextRank = RANK_LEVELS.find(
    (rank) => rank.level === currentRank.level + 1
  ) || null;

  const rankProgress = nextRank
    ? Math.max(
      0,
      Math.min(
        100,
        Math.round(
          Math.min(
            dashboardStats.studySessions / nextRank.sessions,
            dashboardStats.totalMaterials / nextRank.materials
          ) * 100
        )
      )
    )
    : 100;

  // ========================================================
  // AUTH GATE
  // ========================================================

  const sharedQueryId = new URLSearchParams(window.location.search).get("shared");
  if (sharedQueryId) {
    return (
      <div className="app shared-result-page">
        <section className="result-section shared-result-viewer">
          <div className="result-header">
            <div><span className="result-icon">📄</span><div><h2>{sharedPublicData?.title || "Shared StudyQue Result"}</h2><small>Shared using StudyQue</small></div></div>
            <div className="result-actions">
              <button type="button" className="download-button" onClick={handleDownloadSharedPDF} disabled={!result}>📄 Download PDF</button>
              <button type="button" className="secondary-button" onClick={handleCopy} disabled={!result}>📋 Copy</button>
            </div>
          </div>
          {sharedPublicError ? <p role="alert">{sharedPublicError}</p> : !sharedPublicData ? <p>Loading shared result…</p> : (
            <div className="result-content" dir={["urdu", "arabic"].includes(resultLanguage) ? "rtl" : "ltr"}>
              {renderResultLines(result)}
            </div>
          )}
        </section>
      </div>
    );
  }

  // A returning signed-in user gets the loading screen (no welcome flash).
  // A public visitor sees the welcome/public page immediately while Firebase
  // resolves in the background; if a session appears, the app takes over.
  if (!authChecked && hadSignedInSession) {
    return (
      <div className="auth-loading-screen">
        <img src="/favicon.svg" alt="StudyQue" />
        <span>Loading StudyQue...</span>
      </div>
    );
  }

  if (!user) {
    if (authView === "privacy") {
      return (
        <div className="auth-shell">
          <Suspense fallback={<LazyPageFallback />}>
            <PrivacyPolicyPage onBack={() => openPublicPage("welcome")} />
          </Suspense>
          <CookieConsent onPrivacy={() => openPublicPage("privacy")} />
        </div>
      );
    }

    if (authView === "terms") {
      return (
        <div className="auth-shell">
          <Suspense fallback={<LazyPageFallback />}>
            <TermsOfServicePage onBack={() => openPublicPage("welcome")} />
          </Suspense>
          <CookieConsent onPrivacy={() => openPublicPage("privacy")} />
        </div>
      );
    }

    // Plans are viewable without signing in: a visitor simply sees the
    // plans, with no "current plan" markers (currentPlan={null} hides
    // the badge and the Free-card button). No user data is read here.
    if (authView === "plans") {
      return (
        <div className="auth-shell">
          <Suspense fallback={<LazyPageFallback />}>
            <PlansPage currentPlan={null} onBack={() => openPublicPage("welcome")} backLabel="Back" />
          </Suspense>
          <CookieConsent onPrivacy={() => openPublicPage("privacy")} />
        </div>
      );
    }

    if (authView === "about") {
      return (
        <div className="auth-shell">
          <Suspense fallback={<LazyPageFallback />}>
            <AboutPage onBack={() => openPublicPage("welcome")} />
          </Suspense>
          <CookieConsent onPrivacy={() => openPublicPage("privacy")} />
        </div>
      );
    }

    // Round 100: branded 404 for unknown paths (reached via the
    // vercel.json SPA rewrite). Inline styles keep it independent of
    // the stylesheet so it renders even if CSS fails to load.
    if (authView === "notfound") {
      return (
        <div className="auth-shell">
          <div
            style={{
              minHeight: "70vh",
              display: "flex",
              flexDirection: "column",
              alignItems: "center",
              justifyContent: "center",
              textAlign: "center",
              padding: "40px 20px",
              gap: "8px",
            }}
          >
            <img src="/favicon.svg" alt="StudyQue" style={{ width: "64px", height: "64px" }} />
            <div style={{ fontSize: "72px", fontWeight: 800, lineHeight: 1, color: "#1e1b4b" }}>404</div>
            <h1 style={{ fontSize: "24px", margin: "8px 0 0", color: "#1e1b4b" }}>Page not found</h1>
            <p style={{ margin: "0 0 8px", color: "#64748b", maxWidth: "420px", lineHeight: 1.6 }}>
              This page does not exist or was moved. Check the link, or head back home to keep studying.
            </p>
            <p style={{ margin: "0 0 16px", color: "#94a3b8", fontSize: "13px", overflowWrap: "anywhere" }}>
              {window.location.pathname}
            </p>
            <button
              type="button"
              onClick={() => openPublicPage("welcome")}
              style={{
                background: "#1e1b4b",
                color: "#fff",
                border: "none",
                borderRadius: "10px",
                padding: "12px 28px",
                fontSize: "15px",
                fontWeight: 700,
                cursor: "pointer",
              }}
            >
              Back to home
            </button>
          </div>
          <CookieConsent onPrivacy={() => openPublicPage("privacy")} />
        </div>
      );
    }

    if (authView === "login" || authView === "signup") {
      return (
        <AuthPage
          mode={authView}
          onModeChange={openAuth}
          onSubmit={handleAuthSubmit}
          onForgotPassword={handleForgotPassword}
          loading={authLoading}
          error={authError}
          successMessage={authSuccess}
          form={authForm}
          setForm={setAuthForm}
          onGoogleSignIn={handleGoogleSignIn}
          googleLoading={googleLoading}
          onPrivacy={() => openPublicPage("privacy")}
          onTerms={() => openPublicPage("terms")}
          theme={theme}
          onToggleTheme={toggleTheme}
        />
      );
    }

    return (
      <>
        <WelcomePage
          onLogin={() => openAuth("login")}
          onSignup={() => openAuth("signup")}
          onPrivacy={() => openPublicPage("privacy")}
          onTerms={() => openPublicPage("terms")}
          onFeedback={() => setFeedbackOpen(true)}
          onPlans={() => openPublicPage("plans")}
          onAbout={() => openPublicPage("about")}
          theme={theme}
          onToggleTheme={toggleTheme}
        />
        {feedbackOpen && (
          <FeedbackModal user={user} onClose={() => setFeedbackOpen(false)} />
        )}
      </>
    );
  }

  // ========================================================
  // FILE CONVERTERS (client-side; outputs are never saved to history)
  // ========================================================

  const converterOptions = [
    { id: "image-to-pdf", label: "Image to PDF", accept: ".png,.jpg,.jpeg,.webp", multiple: true },
    { id: "pdf-to-image", label: "PDF to Image", accept: ".pdf,application/pdf", multiple: false },
    { id: "word-to-pdf", label: "Word to PDF", accept: ".docx,application/vnd.openxmlformats-officedocument.wordprocessingml.document", multiple: false },
    { id: "pdf-to-word", label: "PDF to Word", accept: ".pdf,application/pdf", multiple: false },
  ];

  const activeConverterOption = converterOptions.find((item) => item.id === activeConverter);

  const chooseConverter = (converterId) => {
    setActiveConverter(converterId);
    setConverterFile(null);
    setConverterMessage("");
    setConverterError("");
    setConvertersMenuOpen(false);
    setMobileMenuOpen(false);
    setConvertersMenuOpen(false);
    setConverterResult(null);
    setConverterDownloadName("");
    requestAnimationFrame(() => document.getElementById("converters-section")?.scrollIntoView({ behavior: "smooth", block: "start" }));
  };

  const downloadBlob = (blob, filename) => {
    const url = URL.createObjectURL(blob);
    const anchor = document.createElement("a");
    anchor.href = url;
    anchor.download = filename;
    document.body.appendChild(anchor);
    anchor.click();
    anchor.remove();
    setTimeout(() => URL.revokeObjectURL(url), 1500);
  };

  const downloadConvertedFile = () => {
    if (!converterResult) return;
    downloadBlob(converterResult, converterDownloadName || "StudyQue-Converted-File");
  };

  const safeDownloadBase = (name) => name.replace(/\.[^.]+$/, "").replace(/[^a-z0-9-_]+/gi, "-").replace(/^-+|-+$/g, "") || "converted-file";

  const handleConverterFiles = (fileList) => {
    const selected = Array.from(fileList || []);
    if (!selected.length) return;
    const accept = (activeConverterOption?.accept || "").split(",").map((x) => x.trim().toLowerCase()).filter(Boolean);
    const matches = (file) => accept.length === 0 || accept.some((rule) =>
      rule.startsWith(".") ? file.name.toLowerCase().endsWith(rule) :
        rule.endsWith("/*") ? file.type.startsWith(rule.slice(0, -1)) : file.type === rule
    );
    const invalid = selected.filter((file) => !matches(file));
    if (invalid.length) {
      setConverterError(`Unsupported file type: ${invalid.map((file) => file.name).join(", ")}. Accepted: ${activeConverterOption?.accept || "supported files"}.`);
      setConverterMessage("");
      return;
    }
    if (!activeConverterOption?.multiple && selected.length > 1) {
      setConverterError("Please select only one file for this conversion.");
      setConverterMessage("");
      return;
    }
    setConverterFile(activeConverterOption?.multiple ? selected : selected[0]);
    setConverterMessage("");
    setConverterError("");
    setConverterResult(null);
    setConverterDownloadName("");
  };

  const runFileConversion = async () => {
    if (!activeConverter || !converterFile) {
      setConverterError("Please select a file first.");
      return;
    }
    setConverterBusy(true);
    setConverterError("");
    setConverterResult(null);
    setConverterDownloadName("");
    try {
      const sourceName = Array.isArray(converterFile) ? converterFile[0]?.name : converterFile.name;
      const baseName = safeDownloadBase(sourceName || "converted-file");

      if (activeConverter === "image-to-pdf") {
        const { jsPDF } = await import("jspdf");
        const pdf = new jsPDF({ orientation: "portrait", unit: "pt", format: "a4" });
        const pageWidth = pdf.internal.pageSize.getWidth();
        const pageHeight = pdf.internal.pageSize.getHeight();
        const selectedFiles = Array.isArray(converterFile) ? converterFile : [converterFile];
        for (let index = 0; index < selectedFiles.length; index += 1) {
          const imageFile = selectedFiles[index];
          const dataUrl = await new Promise((resolve, reject) => {
            const reader = new FileReader();
            reader.onload = () => resolve(reader.result);
            reader.onerror = () => reject(new Error(`Could not read ${imageFile.name}.`));
            reader.readAsDataURL(imageFile);
          });
          const image = new Image();
          image.src = dataUrl;
          await new Promise((resolve, reject) => { image.onload = resolve; image.onerror = reject; });
          if (index > 0) pdf.addPage();
          const scale = Math.min((pageWidth - 48) / image.width, (pageHeight - 48) / image.height);
          const width = image.width * scale;
          const height = image.height * scale;
          const format = imageFile.type === "image/png" ? "PNG" : "JPEG";
          pdf.addImage(dataUrl, format, (pageWidth - width) / 2, (pageHeight - height) / 2, width, height);
        }
        setConverterResult(pdf.output("blob"));
        setConverterDownloadName(`${baseName}.pdf`);
      } else if (activeConverter === "pdf-to-image") {
        const pdfjs = await import("pdfjs-dist");
        pdfjs.GlobalWorkerOptions.workerSrc = (await import("pdfjs-dist/build/pdf.worker.min.mjs?url")).default;
        const pdf = await pdfjs.getDocument({ data: await converterFile.arrayBuffer() }).promise;
        const JSZip = (await import("jszip")).default;
        const zip = new JSZip();
        for (let pageNumber = 1; pageNumber <= pdf.numPages; pageNumber += 1) {
          const page = await pdf.getPage(pageNumber);
          const viewport = page.getViewport({ scale: 2 });
          const canvas = document.createElement("canvas");
          canvas.width = Math.ceil(viewport.width);
          canvas.height = Math.ceil(viewport.height);
          await page.render({ canvasContext: canvas.getContext("2d"), viewport }).promise;
          const blob = await new Promise((resolve) => canvas.toBlob(resolve, "image/png"));
          if (!blob) throw new Error(`Could not export page ${pageNumber}.`);
          zip.file(`${baseName}-page-${pageNumber}.png`, blob);
          canvas.width = 0;
          canvas.height = 0;
        }
        const zipBlob = await zip.generateAsync({ type: "blob" });
        setConverterResult(zipBlob);
        setConverterDownloadName(`${baseName}-images.zip`);
      } else if (activeConverter === "word-to-pdf") {
        const mammoth = await import("mammoth");
        const html2pdfModule = await import("html2pdf.js");
        const html2pdf = html2pdfModule.default || html2pdfModule;
        const converted = await mammoth.convertToHtml({ arrayBuffer: await converterFile.arrayBuffer() });
        const wrapper = document.createElement("div");
        wrapper.style.cssText = "font-family: Arial, sans-serif; color: #172033; background: #fff; padding: 28px; width: 720px; box-sizing: border-box; line-height: 1.55;";
        const content = document.createElement("div");
        content.innerHTML = converted.value;
        content.querySelectorAll("script,style,iframe,object,embed").forEach((node) => node.remove());
        content.querySelectorAll("*").forEach((node) => {
          [...node.attributes].forEach((attribute) => {
            if (/^on/i.test(attribute.name) || (attribute.name === "href" && /^javascript:/i.test(attribute.value))) node.removeAttribute(attribute.name);
          });
        });
        wrapper.appendChild(content);
        const pdfBlob = await html2pdf().set({ margin: 10, image: { type: "jpeg", quality: 0.96 }, html2canvas: { scale: 2, useCORS: true, backgroundColor: "#ffffff" }, jsPDF: { unit: "mm", format: "a4", orientation: "portrait" }, pagebreak: { mode: ["css", "legacy"] } }).from(wrapper).outputPdf("blob");
        setConverterResult(pdfBlob);
        setConverterDownloadName(`${baseName}.pdf`);
      } else if (activeConverter === "pdf-to-word") {
        // Extract selectable PDF text; use OCR for scanned/image-only pages.
        const pdfjs = await import("pdfjs-dist");
        pdfjs.GlobalWorkerOptions.workerSrc = (await import("pdfjs-dist/build/pdf.worker.min.mjs?url")).default;

        const pdf = await pdfjs.getDocument({
          data: new Uint8Array(await converterFile.arrayBuffer()),
        }).promise;
        const { Document, Packer, Paragraph, TextRun, PageBreak } = await import("docx");
        const paragraphs = [
          new Paragraph({
            children: [new TextRun({ text: converterFile.name || "Converted PDF", bold: true, size: 30 })],
            spacing: { after: 300 },
          }),
        ];
        let extractedCharacterCount = 0;
        let ocrWorker = null;
        let ocrPageCount = 0;

        try {
          for (let pageNumber = 1; pageNumber <= pdf.numPages; pageNumber += 1) {
            const page = await pdf.getPage(pageNumber);
            const textContent = await page.getTextContent();
            const pageText = textContent.items
              .filter((item) => typeof item.str === "string")
              .map((item) => item.str)
              .join(" ")
              .trim();

            if (pageText) {
              // Keep selectable text from digitally-created PDF pages.
              let currentLine = "";
              const flushLine = () => {
                const line = currentLine.replace(/[\t ]+/g, " ").trim();
                if (line) {
                  paragraphs.push(new Paragraph({
                    children: [new TextRun({ text: line })],
                    // Set right-to-left paragraph direction for Urdu/Arabic-script text.
                    bidirectional: /[\u0600-\u06FF]/.test(line),
                    spacing: { after: 100 },
                  }));
                  extractedCharacterCount += line.length;
                }
                currentLine = "";
              };

              for (const item of textContent.items) {
                if (typeof item.str !== "string") continue;
                currentLine += item.str;
                if (item.hasEOL) flushLine();
                else currentLine += " ";
              }
              flushLine();
            } else {
              // Render scanned page to canvas and recognize its text with Tesseract.js.
              if (!ocrWorker) {

                const { createWorker } = await import("tesseract.js");
                // Load English + Urdu trained data so mixed-language scans are recognized.
                ocrWorker = await createWorker("eng+urd");
              }

              const viewport = page.getViewport({ scale: 2 });
              const canvas = document.createElement("canvas");
              const context = canvas.getContext("2d");
              if (!context) throw new Error("Could not enable OCR.");
              canvas.width = Math.ceil(viewport.width);
              canvas.height = Math.ceil(viewport.height);
              await page.render({ canvasContext: context, viewport }).promise;

              const { data } = await ocrWorker.recognize(canvas);
              const recognizedText = (data?.text || "").trim();
              canvas.width = 0;
              canvas.height = 0;

              if (recognizedText) {
                recognizedText.split(/\r?\n/).forEach((line) => {
                  const cleanLine = line.replace(/[\t ]+/g, " ").trim();
                  if (!cleanLine) return;
                  paragraphs.push(new Paragraph({
                    children: [new TextRun({ text: cleanLine })],
                    // Urdu is written right-to-left; keep its paragraph direction in DOCX.
                    bidirectional: /[\u0600-\u06FF]/.test(cleanLine),
                    spacing: { after: 100 },
                  }));
                  extractedCharacterCount += cleanLine.length;
                });
                ocrPageCount += 1;
              }
            }

            if (pageNumber < pdf.numPages) {
              paragraphs.push(new Paragraph({ children: [new PageBreak()] }));
            }
          }
        } finally {
          if (ocrWorker) await ocrWorker.terminate();
        }

        if (extractedCharacterCount === 0) {
          throw new Error("No text could be extracted.");
        }

        const documentFile = new Document({
          sections: [{ properties: {}, children: paragraphs }],
        });
        const blob = await Packer.toBlob(documentFile);
        setConverterResult(blob);
        setConverterDownloadName(`${baseName}.docx`);
      }
    } catch (error) {
      console.error("File conversion failed:", error);
      setConverterError(error?.message || "Conversion failed. Please try another file.");
      setConverterMessage("");
    } finally {
      setConverterBusy(false);
    }
  };

  // ROUND 74: rich-footer navigation — always return to the main
  // workspace first, then switch mode / open history / scroll, so the
  // footer links work from sub-view pages too.
  const goToFooterMode = (mode) => {
    setAppView("app");
    setMode(mode);
    setTimeout(() => {
      document.getElementById("action-section")?.scrollIntoView({ behavior: "smooth", block: "start" });
    }, 150);
  };
  const goToFooterTranscribing = () => {
    setAppView("app");
    setTimeout(() => {
      document.getElementById("transcribing-section")?.scrollIntoView({ behavior: "smooth", block: "start" });
    }, 150);
  };
  const goToFooterHistory = () => {
    setAppView("app");
    setShowDashboard(true);
    setDashboardHistoryType("generated");
    setTimeout(() => {
      document.getElementById("dashboard-section")?.scrollIntoView({ behavior: "smooth", block: "start" });
    }, 150);
  };
  const handleFooterTool = (tool) => {
    if (tool.view === "planner") {
      setAppView("planner");
      window.scrollTo({ top: 0 });
      return;
    }
    if (tool.target === "transcribing-section") {
      goToFooterTranscribing();
      return;
    }
    goToFooterMode(tool.mode);
  };

  // ========================================================
  // PHASE 2 SUB-VIEWS (logged-in): Plans / Settings / legal
  // ========================================================
  // Rendered instead of the workspace, with a simple header.
  // The main workspace below is untouched.

  if (appView !== "app") {
    const goBackToApp = () => {
      setAppView("app");
      window.scrollTo({ top: 0 });
    };
    return (
      <div className="app">
        <header className="app-navbar">
          <button
            type="button"
            className="brand-mark sf2-brand-button"
            onClick={goBackToApp}
            aria-label="StudyQue home"
          >
            <img src="/favicon.svg" alt="StudyQue logo" />
            <span>StudyQue</span>
          </button>
          <div className="app-nav-user desktop-nav-user">
            <span className="sf2-nav-plan">Plan: {getPlanId(userPlan) === "pro" ? "Pro" : "Free"}</span>
            <ThemeToggle theme={theme} onToggle={toggleTheme} />
            <button type="button" className="logout-button" onClick={handleLogout}>
              Logout
            </button>
          </div>
        </header>

        {appView === "plans" && (
          <Suspense fallback={<LazyPageFallback />}>
            <PlansPage currentPlan={userPlan} onBack={goBackToApp} />
          </Suspense>
        )}
        {appView === "settings" && (
          <Suspense fallback={<LazyPageFallback />}>
            <SettingsPage
              user={user}
              currentPlan={userPlan}
              onBack={goBackToApp}
              onViewPlans={() => setAppView("plans")}
              onSignOut={handleLogout}
              onAccountDeleted={handleAccountDeleted}
              theme={theme}
              onThemeChange={setTheme}
            />
          </Suspense>
        )}
        {appView === "planner" && (
          <Suspense fallback={<LazyPageFallback />}>
            <StudyPlannerPage user={user} onBack={goBackToApp} />
          </Suspense>
        )}
        {appView === "privacy" && (
          <Suspense fallback={<LazyPageFallback />}>
            <PrivacyPolicyPage onBack={goBackToApp} />
          </Suspense>
        )}
        {appView === "terms" && (
          <Suspense fallback={<LazyPageFallback />}>
            <TermsOfServicePage onBack={goBackToApp} />
          </Suspense>
        )}
        {appView === "about" && (
          <Suspense fallback={<LazyPageFallback />}>
            <AboutPage onBack={goBackToApp} />
          </Suspense>
        )}

        <CookieConsent onPrivacy={() => setAppView("privacy")} />
        {feedbackOpen && (
          <FeedbackModal user={user} onClose={() => setFeedbackOpen(false)} />
        )}
        <RichFooter
          loggedIn
          onTool={handleFooterTool}
          onPricing={() => setAppView("plans")}
          onFeatures={() => goToFooterMode("summary")}
          onFeedback={() => setFeedbackOpen(true)}
          onPrivacy={() => setAppView("privacy")}
          onTerms={() => setAppView("terms")}
          onAbout={() => setAppView("about")}
          onHistory={goToFooterHistory}
        />
      </div>
    );
  }

  // ========================================================
  // UI
  // ========================================================

  return (
    <div className="app">

      {/* ==================================================
          LOGGED-IN NAVBAR
          Desktop: logo + navigation + account
          Mobile: logo + hamburger menu
      ================================================== */}

      <header ref={appNavbarRef} className="app-navbar">
        <a
          className="brand-mark"
          href="#heroclass"
          onClick={() => setMobileMenuOpen(false)}
          aria-label="StudyQue home"
        >
          <img src="/favicon.svg" alt="StudyQue logo" />
          <span>StudyQue</span>
        </a>

        <nav
          id="studyflow-mobile-navigation"
          className={`app-nav-links ${mobileMenuOpen ? "mobile-open" : ""}`}
          aria-label="Main navigation"
        >
          <button
            type="button"
            onClick={() => {
              setMobileMenuOpen(false);
              setShowDashboard(true);
              setDashboardHistoryType(null);
              requestAnimationFrame(() => {
                document.getElementById("dashboard-section")?.scrollIntoView({
                  behavior: "smooth",
                  block: "start",
                });
              });
            }}
          >
            Dashboard
          </button>




          <button
            type="button"
            onClick={() => {
              setMode("summary");
              setMobileMenuOpen(false);
              document.getElementById("action-section")?.scrollIntoView({
                behavior: "smooth",
                block: "start",
              });
            }}
          >
            Features
          </button>

          <button
            type="button"
            onClick={() => {
              setMobileMenuOpen(false);
              setShowDashboard(true);
              setDashboardHistoryType("generated");
              requestAnimationFrame(() => {
                document.getElementById("dashboard-section")?.scrollIntoView({
                  behavior: "smooth",
                  block: "start",
                });
              });
            }}
          >
            Content History
          </button>

          <button
            type="button"
            onClick={() => {
              setMobileMenuOpen(false);
              setAppView("planner");
              window.scrollTo({ top: 0 });
            }}
          >
            Study Planner
          </button>

          <button
            type="button"
            onClick={() => {
              setMobileMenuOpen(false);
              setAppView("plans");
              window.scrollTo({ top: 0 });
            }}
          >
            Pricing
          </button>
          <button
            type="button"
            onClick={() => {
              setMobileMenuOpen(false);
              setGamesOpen(true);
            }}
          >
            Fun Zone
          </button>

          <div
            ref={convertersRef}
            className="converters-nav-wrap"
            onMouseLeave={() => setConvertersMenuOpen(false)}
          >
            <button
              type="button"
              aria-expanded={convertersMenuOpen}
              aria-haspopup="true"
              onClick={() => setConvertersMenuOpen((open) => !open)}
            >
              Convert ▼
            </button>

            {convertersMenuOpen && (
              <div className="converters-dropdown">
                {converterOptions.map((option) => (
                  <button
                    key={option.id}
                    type="button"
                    onClick={() => chooseConverter(option.id)}
                  >
                    {option.label}
                  </button>
                ))}
              </div>
            )}
          </div>


          <div className="mobile-account-block">
            <span>
              👤 {user.displayName || user.email || "Account"}
            </span>
            <button
              type="button"
              className="mobile-logout-button"
              onClick={handleLogout}
            >
              Logout
            </button>
          </div>
        </nav>

        <div className="app-nav-user desktop-nav-user">

          <ThemeToggle theme={theme} onToggle={toggleTheme} />

          <button
            type="button"
            className="settings-gear-button"
            onClick={() => {
              setMobileMenuOpen(false);
              setAppView("settings");
              window.scrollTo({ top: 0 });
            }}
            aria-label="Settings"
            title="Settings"
          >
            <svg viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2" strokeLinecap="round" strokeLinejoin="round" aria-hidden="true">
              <path d="M12.22 2h-.44a2 2 0 0 0-2 2v.18a2 2 0 0 1-1 1.73l-.43.25a2 2 0 0 1-2 0l-.15-.08a2 2 0 0 0-2.73.73l-.22.38a2 2 0 0 0 .73 2.73l.15.1a2 2 0 0 1 1 1.72v.51a2 2 0 0 1-1 1.74l-.15.09a2 2 0 0 0-.73 2.73l.22.38a2 2 0 0 0 2.73.73l.15-.08a2 2 0 0 1 2 0l.43.25a2 2 0 0 1 1 1.73V20a2 2 0 0 0 2 2h.44a2 2 0 0 0 2-2v-.18a2 2 0 0 1 1-1.73l.43-.25a2 2 0 0 1 2 0l.15.08a2 2 0 0 0 2.73-.73l.22-.39a2 2 0 0 0-.73-2.73l-.15-.08a2 2 0 0 1-1-1.74v-.5a2 2 0 0 1 1-1.74l.15-.09a2 2 0 0 0 .73-2.73l-.22-.38a2 2 0 0 0-2.73-.73l-.15.08a2 2 0 0 1-2 0l-.43-.25a2 2 0 0 1-1-1.73V4a2 2 0 0 0-2-2z" />
              <circle cx="12" cy="12" r="3" />
            </svg>
          </button>

          <button
            type="button"
            className="logout-button"
            onClick={handleLogout}
          >
            Logout
          </button>
        </div>

        <ThemeToggle
          theme={theme}
          onToggle={toggleTheme}
          className="theme-toggle-button mobile-header-theme-toggle"
        />

        <button
          type="button"
          className="settings-gear-button mobile-header-settings-button"
          onClick={() => {
            setMobileMenuOpen(false);
            setAppView("settings");
            window.scrollTo({ top: 0 });
          }}
          aria-label="Settings"
          title="Settings"
        >
          <svg viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2" strokeLinecap="round" strokeLinejoin="round" aria-hidden="true">
            <path d="M12.22 2h-.44a2 2 0 0 0-2 2v.18a2 2 0 0 1-1 1.73l-.43.25a2 2 0 0 1-2 0l-.15-.08a2 2 0 0 0-2.73.73l-.22.38a2 2 0 0 0 .73 2.73l.15.1a2 2 0 0 1 1 1.72v.51a2 2 0 0 1-1 1.74l-.15.09a2 2 0 0 0-.73 2.73l.22.38a2 2 0 0 0 2.73.73l.15-.08a2 2 0 0 1 2 0l.43.25a2 2 0 0 1 1 1.73V20a2 2 0 0 0 2 2h.44a2 2 0 0 0 2-2v-.18a2 2 0 0 1 1-1.73l.43-.25a2 2 0 0 1 2 0l.15.08a2 2 0 0 0 2.73-.73l.22-.39a2 2 0 0 0-.73-2.73l-.15-.08a2 2 0 0 1-1-1.74v-.5a2 2 0 0 1 1-1.74l.15-.09a2 2 0 0 0 .73-2.73l-.22-.38a2 2 0 0 0-2.73-.73l-.15.08a2 2 0 0 1-2 0l-.43-.25a2 2 0 0 1-1-1.73V4a2 2 0 0 0-2-2z" />
            <circle cx="12" cy="12" r="3" />
          </svg>
        </button>

        <button
          type="button"
          className="navbar-menu-button"
          onClick={() => setMobileMenuOpen((previous) => !previous)}
          aria-label={mobileMenuOpen ? "Close navigation menu" : "Open navigation menu"}
          aria-expanded={mobileMenuOpen}
          aria-controls="studyflow-mobile-navigation"
        >
          <span />
          <span />
          <span />
        </button>
      </header>


      {feedbackOpen && (
        <FeedbackModal user={user} onClose={() => setFeedbackOpen(false)} />
      )}

      {quizOptionsOpen && (
        <QuizOptionsModal
          mcqValue={mcqCountInput}
          shortValue={shortCountInput}
          onMcqChange={setMcqCountInput}
          onShortChange={setShortCountInput}
          onClose={() => setQuizOptionsOpen(false)}
          onGenerate={(mcqCount, shortCount) => {
            setQuizOptionsOpen(false);
            handleGenerate({ mcqCount, shortCount });
          }}
        />
      )}

      {quotaNotice && (
        <div className="sf2-quota-banner" role="alert">
          <span>
            You&apos;ve reached today&apos;s Free plan limit. Your limit resets
            tomorrow — <strong>OR Upgrade your Plan</strong>. Pro (coming soon) will raise it to
            150 AI calls and 280 transcription minutes a day.
          </span>
          <button type="button" onClick={() => setAppView("plans")}>
            View Plans
          </button>
          <button
            type="button"
            className="sf2-quota-dismiss"
            onClick={() => setQuotaNotice(false)}
            aria-label="Dismiss quota notice"
          >
            ✕
          </button>
        </div>
      )}

      {showOnboarding && (
        <Suspense fallback={null}>
          <OnboardingModal
            onLoadSample={loadSampleLecture}
            onSkip={dismissOnboarding}
          />
        </Suspense>
      )}

      <section
        id="dashboard-section"
        className="dashboard-section"
      >
        <div className="dashboard-welcome">
          <h2>
            {user?.displayName
              ? `Welcome back, ${user.displayName}`
              : "Welcome back"}
          </h2>
          {motivationalQuote && (
            <p
              className="dashboard-motivational-quote"
              style={{
                margin: "12px auto 0",
                maxWidth: "850px",
                color: "#c5d8ff",
                fontSize: "17px",
                fontWeight: 400,
                fontStyle: "italic",
                lineHeight: 1.7,
                textAlign: "center",
                opacity: 0.96,
              }}
            >
              <em>“{motivationalQuote}”</em>
            </p>
          )}
        </div>

        {activeConverter && (
          <section id="converters-section" className="converter-page">
            <div className="converter-header">
              <div>
                <p className="converter-label">File Converter</p>
                <h2>{activeConverterOption?.label}</h2>
              </div>
              <button
                type="button"
                className="converter-close-btn"
                onClick={() => {
                  setActiveConverter("");
                  setConverterFile(null);
                  setConverterMessage("");
                  setConverterError("");
                  setConverterResult(null);
                  setConverterDownloadName("");
                }}
                aria-label="Close converter"
              >
                ✖
              </button>
            </div>

            <label
              className={`converter-upload-area${converterDragging ? " converter-upload-dragging" : ""}`}
              onDragEnter={(event) => { event.preventDefault(); event.stopPropagation(); if (!converterBusy) setConverterDragging(true); }}
              onDragOver={(event) => { event.preventDefault(); event.stopPropagation(); if (!converterBusy) setConverterDragging(true); }}
              onDragLeave={(event) => {
                event.preventDefault(); event.stopPropagation();
                if (!event.currentTarget.contains(event.relatedTarget)) setConverterDragging(false);
              }}
              onDrop={(event) => {
                event.preventDefault(); event.stopPropagation(); setConverterDragging(false);
                if (!converterBusy) handleConverterFiles(event.dataTransfer.files);
              }}
            >
              <span className="converter-folder-icon"><svg
                xmlns="http://www.w3.org/2000/svg"
                viewBox="0 0 24 24"
                height="40"
                width="40"
                fill="#4338ca"
              >
                <path d="M11,19h2V14.83l1.6,1.6L16,15l-4-4L8,15l1.43,1.4L11,14.83V19ZM6,22q-0.82,0-1.41-0.59T4,20V4Q4,3.17 4.59,2.59T6,2h8l6,6V20q0,0.82-0.59,1.41T18,22H6ZM13,9V4H6V20H18V9H13ZM6,4V9V4V9V20V4Z" />
              </svg>
              </span>
              <strong>
                {converterFile
                  ? Array.isArray(converterFile)
                    ? `${converterFile.length} images selected`
                    : converterFile.name
                  : "Drag or browse file to convert"}
              </strong>
              <small>
                {activeConverterOption?.multiple
                  ? "Select one or more PNG, JPG or WEBP images"
                  : activeConverterOption?.accept}
              </small>
              <input
                type="file"
                accept={activeConverterOption?.accept}
                multiple={activeConverterOption?.multiple}
                disabled={converterBusy}
                onChange={(event) => {
                  handleConverterFiles(event.target.files);
                  event.target.value = "";
                }}
              />
            </label>

            {converterError && <p className="converter-error" role="alert">{converterError}</p>}
            {converterMessage && <p className="converter-status" role="status">{converterMessage}</p>}

            <button
              type="button"
              className="converter-submit-btn"
              disabled={converterBusy || (!converterResult && !converterFile)}
              onClick={converterResult ? downloadConvertedFile : runFileConversion}
            >
              {converterBusy ? "Converting..." : converterResult ? "Download Now" : `Convert to ${activeConverter === "pdf-to-image" ? "Images (ZIP)" : activeConverter === "pdf-to-word" ? "Word" : "PDF"}`}
            </button>
          </section>
        )}

        {showDashboard && (
          <div className="dashboard-panel" id="dashboard-section">
            <div className="dashboard-heading">
              <div className="dashboard-heading-content">

                <h2>{dashboardHistoryType === "generated" ? "Your History" : dashboardHistoryType === "previous-flashcards" ? "Previous Flashcards" : dashboardHistoryType === "previous-tests" ? "Previous Test Concepts" : "Your Dashboard"}</h2>
                <p>
                  {dashboardHistoryType === "generated"
                    ? "Open any previous generated result from your study sessions."
                    : dashboardHistoryType === "previous-flashcards"
                      ? "Open a previous flashcard set to review it again."
                      : dashboardHistoryType === "previous-tests"
                        ? "Open a previous test to attempt it again."
                        : "Your personal StudyQue progress and activity."}
                </p>
              </div>

              <div style={{ display: "flex", alignItems: "center", gap: "10px", flexWrap: "wrap", justifyContent: "flex-end" }}>
                {dashboardHistoryType === "generated" && (
                  <>
                    <button
                      type="button"
                      className="dashboard-history-open"
                      onClick={() => setDashboardHistoryType("previous-flashcards")}
                    >
                      Flashcards
                    </button>
                    <button
                      type="button"
                      className="dashboard-history-open"
                      onClick={() => setDashboardHistoryType("previous-tests")}
                    >
                      Test Concepts
                    </button>
                  </>
                )}
                <button
                  type="button"
                  className="dashboard-history-close"
                  onClick={closeDashboardHistory}
                  aria-label="Close dashboard history"
                >
                  ✖
                </button>
              </div>
            </div>

            {!dashboardHistoryType && !dashboardLoading && dashboardMaterialsHistory.length === 0 && dashboardFlashcardHistory.length === 0 && dashboardGeneratedHistory.length === 0 && (
              <div className="dashboard-empty-state" role="status">
                <span aria-hidden="true" className="dashboard-empty-state-icon">📚</span>
                <h3>Upload your first lecture</h3>
                <p>Paste your notes, upload a file, or transcribe a recording — StudyQue will turn it into a summary, quiz and flashcards.</p>
                <div className="dashboard-empty-state-actions">
                  <button
                    type="button"
                    className="dashboard-empty-state-primary"
                    onClick={() => document.getElementById("inputcard")?.scrollIntoView({ behavior: "smooth", block: "start" })}
                  >
                    Upload your first lecture
                  </button>
                  <button
                    type="button"
                    className="dashboard-empty-state-secondary"
                    onClick={loadSampleLecture}
                  >
                    ✨ Try the sample lecture
                  </button>
                </div>
              </div>
            )}

            {dashboardLoading ? (
              <div>
                Loading your dashboard...
              </div>
            ) : (
              <>
                {!dashboardHistoryType && (
                  <>
                  <div className="dashboard-stats-grid">
                    {[
                      {
                        title: "Total Materials",
                        value: dashboardStats.totalMaterials,
                        text: "Files uploaded",
                        icon: "📄",
                        historyType: "materials",
                      },
                      {
                        title: "Study Sessions",
                        value: dashboardStats.studySessions,
                        text: "Learning features",
                        icon: "📚",
                      },
                      {
                        title: `Level ${currentRank.level} • ${currentRank.name}`,
                        value: currentRank.icon,
                        text: nextRank
                          ? `${rankProgress}% to Level ${nextRank.level}`
                          : "Maximum rank reached",
                        icon: "🏆",
                        rankCard: true,
                      },
                    ].map((stat) => (
                      <div
                        key={stat.title}
                        className={
                          stat.rankCard
                            ? "dashboard-stat-card dashboard-rank-card"
                            : stat.historyType
                              ? "dashboard-stat-card dashboard-stat-card-clickable"
                              : "dashboard-stat-card"
                        }
                        role={stat.historyType ? "button" : undefined}
                        tabIndex={stat.historyType ? 0 : undefined}
                        onClick={
                          stat.historyType
                            ? () => toggleDashboardHistory(stat.historyType)
                            : undefined
                        }
                        onKeyDown={
                          stat.historyType
                            ? (event) => {
                              if (event.key === "Enter" || event.key === " ") {
                                event.preventDefault();
                                toggleDashboardHistory(stat.historyType);
                              }
                            }
                            : undefined
                        }
                      >
                        <div className="dashboard-stat-top">
                          <h3>{stat.title}</h3>

                          <span
                            aria-hidden="true"
                            className="dashboard-stat-icon"
                          >
                            {stat.icon}
                          </span>
                        </div>

                        <strong><AnimatedNumber value={stat.value} /></strong>

                        <p>{stat.text}</p>

                        {stat.rankCard && nextRank && (
                          <div className="dashboard-rank-progress">
                            <div className="dashboard-rank-progress-track">
                              <span style={{ width: `${rankProgress}%` }} />
                            </div>
                            <small>
                              {dashboardStats.studySessions}/{nextRank.sessions} sessions • {dashboardStats.totalMaterials}/{nextRank.materials} materials
                            </small>
                          </div>
                        )}

                        {stat.historyType && (
                          <small className="dashboard-card-hint">
                            {dashboardHistoryType === stat.historyType
                              ? "Click to close"
                              : "Click to view history"}
                          </small>
                        )}
                      </div>
                    ))}
                  </div>
                  <Suspense fallback={null}>
                    <DashboardAnalytics
                      stats={dashboardStats}
                      materials={dashboardMaterialsHistory}
                      flashcards={dashboardFlashcardHistory}
                      generated={dashboardGeneratedHistory}
                    />
                  </Suspense>
                  </>
                )}

                {dashboardHistoryType && (
                  <div className="dashboard-history-panel">
                    <div className="dashboard-history-header">
                      {dashboardHistoryType !== "generated" && (
                        <div>
                          <h3>
                            {dashboardHistoryType === "materials"
                              ? "Uploaded Materials"
                              : dashboardHistoryType === "flashcards" || dashboardHistoryType === "previous-flashcards"
                                ? "Previous Flashcard Sets"
                                : "Previous Test Concepts"}
                          </h3>
                          <p>
                            {dashboardHistoryType === "materials"
                              ? "Files uploaded by your account."
                              : dashboardHistoryType === "flashcards" || dashboardHistoryType === "previous-flashcards"
                                ? "Open a previous set to review the cards again."
                                : "Open a previous test to attempt the questions again."}
                          </p>
                        </div>
                      )}


                    </div>

                    {dashboardHistoryType === "materials" ? (
                      dashboardMaterialsHistory.length > 0 ? (
                        <ul className="dashboard-material-list">
                          {dashboardMaterialsHistory.flatMap((historyItem, historyIndex) =>
                            (Array.isArray(historyItem.fileNames) ? historyItem.fileNames : []).map(
                              (fileName, fileIndex) => (
                                <li key={`${historyItem.id}-${historyIndex}-${fileIndex}`}>
                                  <span aria-hidden="true">📄</span>
                                  <span>{fileName}</span>
                                </li>
                              )
                            )
                          )}
                        </ul>
                      ) : (
                        <p className="dashboard-history-empty">
                          No uploaded files found yet.
                        </p>
                      )
                    ) : (dashboardHistoryType === "flashcards" || dashboardHistoryType === "previous-flashcards") && dashboardFlashcardHistory.length > 0 ? (
                      <div className="dashboard-flashcard-history">
                        {dashboardFlashcardHistory.map((historyItem, index) => (
                          <div
                            className="dashboard-flashcard-history-item"
                            key={historyItem.id || index}
                          >
                            <div className="dashboard-flashcard-history-info">
                              <strong>
                                {historyItem.type || historyItem.mode || "Study content"}
                              </strong>
                              <span>
                                {new Date(
                                  Number(historyItem.createdAt || Date.now())
                                ).toLocaleString("en-US", {
                                  month: "numeric",
                                  day: "numeric",
                                  year: "numeric",
                                  hour: "numeric",
                                  minute: "2-digit",
                                  second: "2-digit",
                                  hour12: true
                                })}
                              </span>
                            </div>

                            <button
                              type="button"
                              className="dashboard-history-open"
                              onClick={() => openGeneratedHistoryItem({
                                ...historyItem,
                                kind: "flashcards",
                                type: "Flashcards",
                                content: { kind: "flashcards", cards: historyItem.cards || [] },
                              })}
                            >
                              Open
                            </button>
                          </div>
                        ))}
                      </div>
                    ) : dashboardHistoryType === "flashcards" || dashboardHistoryType === "previous-flashcards" ? (
                      <p className="dashboard-history-empty">No previous flashcard sets found yet.</p>
                    ) : dashboardHistoryType === "previous-tests" ? (
                      dashboardGeneratedHistory.filter((item) => item.kind === "test" || item.content?.kind === "test").length > 0 ? (
                        <div className="dashboard-flashcard-history">
                          {dashboardGeneratedHistory
                            .filter((item) => item.kind === "test" || item.content?.kind === "test")
                            .map((historyItem) => (
                              <div className="dashboard-flashcard-history-item" key={historyItem.id}>
                                <div className="dashboard-flashcard-history-info">
                                  <strong>{(historyItem.title || "Test Concepts").replace(/\s+-\s+\d{1,2}\/\d{1,2}\/\d{2,4}.*$/, "")}</strong>
                                  <span>{new Date(Number(historyItem.createdAt || Date.now())).toLocaleString()}</span>
                                  <small>Files: {(historyItem.sourceFiles || []).join(", ") || "Pasted study material"}</small>
                                </div>
                                <button
                                  type="button"
                                  className="dashboard-history-open"
                                  onClick={() => openGeneratedHistoryItem(historyItem)}
                                >
                                  Open
                                </button>
                              </div>
                            ))}
                        </div>
                      ) : (
                        <p className="dashboard-history-empty">No previous test concepts found yet.</p>
                      )
                    ) : dashboardGeneratedHistory.length > 0 ? (
                      <div className="dashboard-flashcard-history">
                        {dashboardGeneratedHistory
                          .filter((historyItem) => {
                            const type = (
                              historyItem.type ||
                              historyItem.mode ||
                              ""
                            ).toLowerCase().trim();

                            return [
                              "summary",
                              "explain",
                              "explanation",
                              "quiz",
                              "mind map",
                              "ai check",
                              "plagiarism check"
                            ].includes(type);
                          })
                          .map((historyItem) => (
                            <div
                              className="dashboard-flashcard-history-item"
                              key={historyItem.id}
                            >
                              <div className="dashboard-flashcard-history-info">
                                <strong>
                                  {historyItem.type || historyItem.mode || "Study content"}
                                </strong>

                                <span>
                                  {new Date(
                                    Number(historyItem.createdAt || Date.now())
                                  ).toLocaleString("en-US", {
                                    month: "numeric",
                                    day: "numeric",
                                    year: "numeric",
                                    hour: "numeric",
                                    minute: "2-digit",
                                    second: "2-digit",
                                    hour12: true,
                                  })}
                                </span>
                              </div>

                              <div
                                className="dashboard-history-actions"
                                style={{
                                  display: "flex",
                                  flexWrap: "wrap",
                                  gap: "8px"
                                }}
                              >
                                <button
                                  type="button"
                                  className="dashboard-history-open"
                                  onClick={() => openGeneratedHistoryItem(historyItem)}
                                >
                                  Open
                                </button>

                                <button
                                  type="button"
                                  className="dashboard-history-open"
                                  onClick={() => downloadHistoryPdf(historyItem)}
                                >
                                  <svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 24 24" height="24px" width="24px" fill="#ffffff"><path d="M4,22V20H20v2H4Zm8-4L5,9H9V2h6V9h4l-7,9Zm0-3.25L14.9,11H13V4H11v7H9.1L12,14.75ZM12,11Z" /></svg>
                                </button>
                              </div>
                            </div>
                          ))}
                      </div>
                    ) : (
                      <p className="dashboard-history-empty">
                        No generated content has been saved yet.
                      </p>
                    )}
                  </div>
                )}
              </>
            )}

          </div>
        )
        }
      </section >

      <main className="container">


        {/* =================================================
            HERO
        ================================================= */}

        <section className="hero" id="heroclass">

          <h1>
            Study smarter,
            <br />

            <span className="spann">
              Understand faster.
            </span>
          </h1>

          <p>
            Upload your study material or paste
            your notes, then let AI help you learn.
          </p>

        </section>

        {/* =================================================
            MATERIAL INPUT
        ================================================= */}

        <section
          className="input-card"
          id="inputcard"
        >

          <div className="card-header">

            <h2>
              Study Material
            </h2>

            <p>
              Paste your notes or upload a
              document or image.
            </p>

          </div>

          {/* TEXTAREA */}

          <textarea
            value={text}
            onChange={(event) => {
              setText(
                event.target.value
              );

              setFile(null);
              setFiles([]);
              setMaterialReady(false);
              setResult("");
              setResultLanguage("");
              setFlashcards([]);
              setFlashcardIndex(0);
              setFlashcardFlipped(false);

              setChatMessages([]);
              setChatQuestion("");

              stopSpeech();
            }}
            placeholder="Paste your study material here..."
          />

          <button
            type="button"
            className="sf2-sample-lecture-button"
            onClick={loadSampleLecture}
          >
            ✨ No material handy? Try the sample lecture
          </button>

          {/* DIVIDER */}

          <div className="divider">
            <span>
              OR
            </span>
          </div>

          {/* UPLOAD */}

          <label
            className={`upload-box${isDraggingFiles ? " upload-box-dragging" : ""}`}
            onDragEnter={handleUploadDragOver}
            onDragOver={handleUploadDragOver}
            onDragLeave={handleUploadDragLeave}
            onDrop={handleUploadDrop}
            aria-label="Upload documents or images. Drag and drop files here or click to browse."
          >

            <span className="upload-icon">
              <svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 24 24" height="40px" width="40px" fill="#4338ca"><path d="M11,19h2V14.83l1.6,1.6L16,15l-4-4L8,15l1.43,1.4L11,14.83V19ZM6,22q-0.82,0-1.41-0.59T4,20V4Q4,3.17 4.59,2.59T6,2h8l6,6V20q0,0.82-0.59,1.41T18,22H6ZM13,9V4H6V20H18V9H13ZM6,4V9V4V9V20V4Z" /></svg>
            </span>

            <strong>
              {processing
                ? "Analyzing selected files..."
                : "Upload your documents or images"}
            </strong>

            <small>
              Drag & drop or click to browse multiple PDF, DOCX, PPTX,
              JPG, PNG, WEBP, HEIC or HEIF files
            </small>

            <input
              type="file"
              multiple
              accept=".pdf,.docx,.pptx,.png,.jpg,.jpeg,.webp,.heic,.heif"
              onChange={
                handleFileChange
              }
              disabled={processing}
            />

          </label>

          {/* MOBILE CAMERA */}

          {/* MOBILE CAMERA */}
          <div className="camera-upload">
            <button
              type="button"
              className="camera-button camera-button-large"
              onClick={(event) => {
                event.preventDefault();
                event.stopPropagation();
                openCamera();
              }}
              disabled={processing}
              title="Take a photo"
              aria-label="Take a photo"
            >
              <span className="camera-icon-wrap">
                <svg
                  className="camera-svg"
                  viewBox="0 0 100 100"
                  xmlns="http://www.w3.org/2000/svg"
                  aria-hidden="true"
                >
                  <path
                    className="camera-corner"
                    d="M12 30V12H30 M70 12H88V30 M88 70V88H70 M30 88H12V70"
                  />

                  <rect
                    className="camera-body"
                    x="25"
                    y="32"
                    width="50"
                    height="40"
                    rx="8"
                  />

                  <circle
                    className="camera-lens"
                    cx="50"
                    cy="52"
                    r="11"
                  />

                  <circle
                    className="camera-dot"
                    cx="65"
                    cy="41"
                    r="3"
                  />
                </svg>
              </span>

              <span className="camera-text">
                Take Photo
              </span>
            </button>

            <input
              ref={cameraInputRef}
              type="file"
              accept="image/*"
              capture="environment"
              onChange={handleCameraCapture}
              disabled={processing}
              style={{ display: "none" }}
            />
          </div>

          {/* SELECTED FILE */}

          {files.length > 0 && (
            <div className="selected-file selected-files">

              <div className="selected-files-header">
                📎 Selected {files.length} file{files.length === 1 ? "" : "s"}
              </div>

              <div className="selected-files-list">
                {files.map((selectedFile, index) => (
                  <div className="selected-file-item" key={`${selectedFile.name}-${selectedFile.lastModified}-${index}`}>
                    <span>📄</span>
                    <strong title={selectedFile.name}>
                      {selectedFile.name}
                    </strong>
                    <small>
                      {(selectedFile.size / (1024 * 1024)).toFixed(2)} MB
                    </small>
                    <button
                      type="button"
                      className="selected-file-remove"
                      onClick={() => handleRemoveSelectedFile(index)}
                      aria-label={`Remove ${selectedFile.name}`}
                      title="Remove file"
                      style={{
                        width: "22px",
                        height: "22px",
                        minWidth: "22px",
                        padding: 0,
                        marginLeft: "8px",
                        borderRadius: "50%",
                        display: "inline-flex",
                        alignItems: "center",
                        justifyContent: "center",
                        flexShrink: 0,
                        lineHeight: 1,
                        fontSize: "16px",
                        cursor: "pointer",
                      }}
                    >
                      ×
                    </button>
                  </div>
                ))}
              </div>

            </div>
          )}

        </section>



        {/* =================================================
            ACTION SECTION
        ================================================= */}

        <section className="action-section" id="action-section">

          {/* HEADING + CHATBOT ICON */}

          <div className="action-heading-row">

            <h2>
              What would you like to do?
            </h2>

            <button
              type="button"
              className={`chatbot-heading-button ${chatOpen
                ? "chatbot-heading-active"
                : ""
                }`}
              onClick={toggleChat}
              aria-label={
                chatOpen
                  ? "Close AI chatbot"
                  : "Open AI chatbot"
              }
              title={
                chatOpen
                  ? "Close AI chatbot"
                  : "Ask StudyQue"
              }
            >

              <span className="heading-robot-icon">
                <img src={AGENT_ICON_DATA_URI} alt="StudyQue" />
              </span>

            </button>

          </div>

          {/* MODE BUTTONS */}

          <div className="mode-buttons">

            {/* SUMMARY */}

            <button type="button"
              className={
                mode === "summary"
                  ? "mode active"
                  : "mode"
              }
              onClick={() =>
                setMode("summary")
              }
            >

              <span>
                📝
              </span>

              <div>

                <strong>
                  Summary
                </strong>

                <small>
                  Key points from your material
                </small>

              </div>

            </button>

            {/* EXPLAIN */}

            <button type="button"
              className={
                mode === "explain"
                  ? "mode active"
                  : "mode"
              }
              onClick={() =>
                setMode("explain")
              }
            >

              <span>
                💡
              </span>

              <div>

                <strong>
                  Explanation
                </strong>

                <small>
                  Understand difficult concepts
                </small>

              </div>

            </button>

            {/* QUIZ */}

            <button type="button"
              className={
                mode === "quiz"
                  ? "mode active"
                  : "mode"
              }
              onClick={() =>
                setMode("quiz")
              }
            >

              <span>
                🧠
              </span>

              <div>

                <strong>
                  Quiz
                </strong>

                <small>
                  Test your knowledge
                </small>

              </div>

            </button>

            {/* FLASHCARDS */}

            <button type="button"
              className={
                mode === "flashcards"
                  ? "mode active"
                  : "mode"
              }
              onClick={() =>
                setMode("flashcards")
              }
            >

              <span>
                📚
              </span>

              <div>

                <strong>
                  Flashcards
                </strong>

                <small>
                  Review key concepts quickly
                </small>

              </div>

            </button>

            {/* TEST CONCEPTS */}

            <button type="button"
              className={
                mode === "test"
                  ? "mode active"
                  : "mode"
              }
              onClick={() => setMode("test")}
            >
              <span>⏱️</span>
              <div>
                <strong>Test concepts</strong>
                <small>MCQ's test from your material</small>
              </div>
            </button>

            {/* MIND MAP */}

            <button type="button"
              className={
                mode === "mindmap"
                  ? "mode active"
                  : "mode"
              }
              onClick={() => setMode("mindmap")}
            >
              <span>
                <svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 24 24" width="25" height="25" aria-hidden="true">
                  <g stroke="currentColor" strokeWidth="1.4" strokeLinecap="round">
                    <line x1="12" y1="12" x2="5.4" y2="5.4" />
                    <line x1="12" y1="12" x2="18.6" y2="5.4" />
                    <line x1="12" y1="12" x2="5.4" y2="18.6" />
                    <line x1="12" y1="12" x2="18.6" y2="18.6" />
                  </g>
                  <g fill="currentColor">
                    <circle cx="12" cy="12" r="4" />
                    <circle cx="5" cy="5" r="2.4" />
                    <circle cx="19" cy="5" r="2.4" />
                    <circle cx="5" cy="19" r="2.4" />
                    <circle cx="19" cy="19" r="2.4" />
                  </g>
                </svg>
              </span>
              <div>
                <strong>Mind Map</strong>
                <small>See your lecture as a concept map</small>
              </div>
            </button>

            {/* AI DETECTOR */}

            <button type="button"
              className={
                mode === "ai-detector"
                  ? "mode active"
                  : "mode"
              }
              onClick={() => setMode("ai-detector")}
            >
              <span>
                <svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 24 24" width="25" height="25" aria-hidden="true">
                  <g fill="none" stroke="currentColor" strokeWidth="1.8" strokeLinecap="round" strokeLinejoin="round">
                    <path d="M12 3l7 3v5c0 4.5-3 8.5-7 10-4-1.5-7-5.5-7-10V6l7-3z" />
                    <path d="M9 12l2 2 4-4" />
                  </g>
                </svg>
              </span>
              <div>
                <strong>Plagiarism Checker</strong>
                <small>Check if text is AI or human-written</small>
              </div>
            </button>

            {/* ORAL TEST */}

            <button type="button"
              className={
                mode === "oral"
                  ? "mode active"
                  : "mode"
              }
              onClick={() => setMode("oral")}
            >
              <span>🎙️</span>
              <div>
                <strong>Oral Test</strong>
                <small>Answer questions by speaking</small>
              </div>
            </button>

          </div>

          {/* GENERATE */}

          <button
            className="generate-button"
            onClick={() => handleGenerate()}
            disabled={
              processing ||
              generating ||
              flashcardsLoading ||
              testLoading ||
              mindmapLoading ||
              aiDetectionChecking ||
              oralExam.listening
            }
          >
            {aiDetectionChecking
              ? "⏳ Checking…"
              : testLoading
              ? "⏳ Generating..."
              : generating || flashcardsLoading || mindmapLoading
                ? "⏳ Generating..."
                : mode === "ai-detector"
                  ? "🔍 Check if AI-written"
                  : mode === "flashcards"
                  ? "✨ Generate Flashcards"
                  : mode === "oral"
                    ? "🎙️ Start Oral Test"
                    : mode === "test"
                      ? "✨ Generate Test"
                      : mode === "mindmap"
                        ? "✨ Generate Mind Map"
                        : `✨ Generate ${mode}`}
          </button>

          {mode === "ai-detector" && (
            <p className="ai-detector-limit">
              {aiDetectionRemaining > 0
                ? `${aiDetectionRemaining} free check${aiDetectionRemaining === 1 ? "" : "s"} left today`
                : "No checks left today — come back tomorrow. OR Upgrade your Plan"}
            </p>
          )}

        </section>


        {/* =================================================
            GENERATED RESULT
        ================================================= */}

        {(result || generating || (mode === "flashcards" && flashcardsLoading) || (mode === "test" && testLoading) || (mode === "mindmap" && mindmapLoading) || (mode === "ai-detector" && (aiDetectionReport || aiDetectionChecking || aiDetectionNotice))) && (
          <section
            className={
              (generating && !result) || ((mode === "flashcards" && flashcardsLoading) || (mode === "test" && testLoading) || (mode === "mindmap" && mindmapLoading)) || (mode === "ai-detector" && aiDetectionChecking && !aiDetectionReport)
                ? "result-section result-generating-state"
                : "result-section"
            }
            id="result-section"
          >

            <div className="result-header">

              <div>

                <span className="result-icon">

                  {mode === "ai-detector"
                    ? (
                      <svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 24 24" width="25" height="25" aria-hidden="true">
                        <g fill="none" stroke="currentColor" strokeWidth="1.8" strokeLinecap="round" strokeLinejoin="round">
                          <path d="M12 3l7 3v5c0 4.5-3 8.5-7 10-4-1.5-7-5.5-7-10V6l7-3z" />
                          <path d="M9 12l2 2 4-4" />
                        </g>
                      </svg>
                    )
                    : mode === "summary"
                      ? "📝"
                      : mode === "explain"
                        ? "💡"
                        : mode === "quiz"
                          ? "🧠"
                          : mode === "flashcards"
                            ? "📚"
                            : mode === "test"
                              ? "⏱️"
                              : mode === "mindmap"
                                ? "🗺️"
                                : "🧠"}

                </span>

                <div>

                  <h2>

                    {resultTitleForMode(mode)}

                  </h2>

                  <small>

                    {mode === "ai-detector"
                      ? (getCurrentSourceFileNames()[0] || "Your document")
                      : resultLanguage ===
                        "arabic"
                        ? "العربية"
                        : resultLanguage ===
                          "urdu"
                          ? "Urdu"
                          : resultLanguage ===
                            "mixed"
                            ? "Mixed language"
                            : "English"}

                  </small>

                </div>

              </div>

              {/* RESULT ACTIONS */}

              <div className="result-actions">

                {mode !== "ai-detector" && (<>
                <button
                  onClick={
                    handleCopy
                  }
                  className="secondary-button"
                  title="Copy result"
                >
                  <svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 24 24" height="17px" width="17px" fill="#000000"><path d="M9,18q-0.82,0-1.41-0.59T7,16V4Q7,3.17 7.59,2.59T9,2h9q0.82,0 1.41,0.59T20,4V16q0,0.82-0.59,1.41T18,18H9Zm0-2h9V4H9V16ZM5,22q-0.83,0-1.41-0.59T3,20V6H5V20H16v2H5Zm4-6V4V16Z" /></svg>
                </button>

                <button
                  onClick={
                    handleDownloadPDF
                  }
                  className="download-button"
                  title="Download PDF"
                >
                  <svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 24 24" height="17px" width="17px" fill="#e3e3e3"><path d="M4,22V20H20v2H4Zm8-4L5,9H9V2h6V9h4l-7,9Zm0-3.25L14.9,11H13V4H11v7H9.1L12,14.75ZM12,11Z" /></svg>
                </button>

                <button
                  type="button"
                  onClick={handleShareResult}
                  className="share-button"
                  title="Copy a shareable link"
                >
                  <svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 24 24" height="16.5px" width="16.5px" fill="#e3e3e3"><path d="M17,22q-1.25,0-2.13-0.88T14,19q0-0.15 0.08-0.7L7.05,14.2q-0.4,0.38-0.93,0.59T5,15q-1.25,0-2.13-0.88T2,12T2.88,9.88T5,9Q5.6,9 6.13,9.21T7.05,9.8l7.03-4.1q-0.05-0.18-0.06-0.34T14,5q0-1.25 0.88-2.13T17,2t2.13,0.88T20,5T19.13,7.13T17,8q-0.6,0-1.13-0.21T14.95,7.2L7.93,11.3q0.05,0.18 0.06,0.34T8,12T7.99,12.36T7.93,12.7l7.03,4.1q0.4-0.38 0.92-0.59T17,16q1.25,0 2.13,0.88T20,19t-0.88,2.13T17,22Zm0-2q0.43,0 0.71-0.29Q18,19.43 18,19t-0.29-0.71T17,18t-0.71,0.29T16,19t0.29,0.71T17,20ZM5,13q0.43,0 0.71-0.29Q6,12.43 6,12T5.71,11.29T5,11q-0.42,0-0.71,0.29T4,12t0.29,0.71T5,13ZM17.71,5.71Q18,5.43 18,5T17.71,4.29T17,4T16.29,4.29T16,5t0.29,0.71T17,6t0.71-0.29ZM17,19ZM5,12ZM17,5Z" /></svg>
                </button>

                <button
                  onClick={
                    handleReadAloud
                  }
                  className="read-aloud-button"
                  title={
                    isSpeaking
                      ? "Stop reading"
                      : "Read result aloud"
                  }
                >

                  {isSpeaking
                    ? "🔇"
                    : "🔊"}

                </button>
                </>)}

                {mode !== "ai-detector" && !openedFromHistory && (
                <button
                  type="button"
                  onClick={mode === "ai-detector" ? handleSaveAIDetection : handleSaveResult}
                  className="save-history-button"
                  title={mode === "ai-detector"
                    ? (aiDetectionSaved ? "Saved to history" : "Save this AI detection report to history")
                    : (resultSaved ? "Saved to history" : "Save this result to history")}
                  disabled={mode === "ai-detector"
                    ? (aiDetectionSaved || !aiDetectionReport)
                    : (resultSaved || !result?.trim())}
                >
                  {(mode === "ai-detector" ? aiDetectionSaved : resultSaved) ? (
                    "✓ Saved"
                  ) : (
                    <>
                      <svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 24 24" height="16px" width="16px" fill="currentColor"><path d="M17,3H7A2,2 0 0,0 5,5V21L12,18L19,21V5C19,3.89 18.1,3 17,3Z" /></svg>
                      Save
                    </>
                  )}
                </button>
                )}

                <button
                  type="button"
                  className="close-result-button"
                  onClick={() => {
                    if (openedFromHistory) {
                      closeOpenedHistoryContent();
                    } else if (mode === "ai-detector") {
                      stopSpeech();
                      setAiDetectionReport(null);
                      setAiDetectionSaved(false);
                      setAiDetectionNotice("");
                    } else {
                      stopSpeech();
                      setResult("");
                      setResultLanguage("");
                      setResultSaved(false);
                    }
                  }}
                  title="Close result"
                  aria-label="Close result"
                >
                  ✖
                </button>

              </div>

            </div>

            {/* RESULT CONTENT */}

            <div
              className="result-content"
              dir={
                resultLanguage ===
                  "arabic" ||
                  resultLanguage ===
                  "urdu"
                  ? "rtl"
                  : "ltr"
              }
            >

              {generating && !result && (
                <div className="result-generating" role="status">
                  <span className="result-generating-spinner" aria-hidden="true" />
                  <strong>
                    {mode === "quiz"
                      ? "Generating your quiz…"
                      : mode === "summary"
                        ? "Generating your summary…"
                        : "Generating your explanation…"}
                  </strong>
                  <span className="result-generating-sub">
                    Please keep this page open.
                  </span>
                </div>
              )}

              {mode === "ai-detector" && aiDetectionChecking && !aiDetectionReport && (
                <div className="result-generating" role="status">
                  <span className="result-generating-spinner" aria-hidden="true" />
                  <strong>Checking if AI-written…</strong>
                  <span className="result-generating-sub">
                    Analysing writing patterns…
                  </span>
                </div>
              )}

              {((mode === "flashcards" && flashcardsLoading) || (mode === "test" && testLoading) || (mode === "mindmap" && mindmapLoading)) && (
                <div className="result-generating" role="status">
                  <span className="result-generating-spinner" aria-hidden="true" />
                  <strong>
                    {mode === "flashcards"
                      ? "Generating your flashcards…"
                      : mode === "test"
                        ? "Generating your test…"
                        : "Generating your mind map…"}
                  </strong>
                  <span className="result-generating-sub">
                    Please keep this page open.
                  </span>
                </div>
              )}

              {mode === "ai-detector" && aiDetectionNotice && !aiDetectionReport && (
                <p className="ai-detector-notice" role="alert">{aiDetectionNotice}</p>
              )}

              {mode === "ai-detector" && aiDetectionReport && (
                <div className="ai-detector-report">
                  {aiDetectionReport.legacy ? (
                    <>
                      <div className="ai-detector-score-row">
                        <div className={`ai-detector-score ai-detector-${aiDetectionReport.percentage < 20 ? "low" : aiDetectionReport.percentage <= 50 ? "medium" : "high"}`}>
                          <strong>{aiDetectionReport.percentage}%</strong>
                          <span>similarity</span>
                        </div>
                        <div className="ai-detector-summary">
                          <p>
                            {aiDetectionReport.matchedSentences} of {aiDetectionReport.totalSentences} sentence{aiDetectionReport.totalSentences === 1 ? "" : "s"} matched a saved item.
                          </p>
                          <p className="ai-detector-note">Saved before the AI detector update — this report compared your document with your saved library.</p>
                        </div>
                      </div>

                      {aiDetectionReport.sources?.length > 0 && (
                        <div className="ai-detector-sources">
                          <h3>Matched sources</h3>
                          {aiDetectionReport.sources.map((source) => (
                            <div className="ai-detector-source-row" key={source.title}>
                              <span className="ai-detector-source-title">{source.title}</span>
                              <span className="ai-detector-source-percent">{source.percent}%</span>
                              <small>{source.matchedCount} sentence{source.matchedCount === 1 ? "" : "s"}</small>
                            </div>
                          ))}
                        </div>
                      )}

                      {aiDetectionReport.matches?.length > 0 ? (
                        <div className="ai-detector-matches">
                          <h3>Matched sentences</h3>
                          {aiDetectionReport.matches.map((match, index) => (
                            <blockquote className="ai-detector-match" key={index}>
                              <p>&ldquo;{match.sentence}&rdquo;</p>
                              <cite>Source: {match.sourceTitle}</cite>
                            </blockquote>
                          ))}
                        </div>
                      ) : (
                        <p className="ai-detector-no-match">No matches found — this document does not overlap with your saved materials.</p>
                      )}
                    </>
                  ) : (
                    <>
                      <div className="ai-detector-score-row">
                        <div className={`ai-detector-score ai-detector-${aiDetectionReport.percentage >= 70 ? "high" : aiDetectionReport.percentage >= 40 ? "medium" : "low"}`}>
                          <strong>{aiDetectionReport.percentage}%</strong>
                          <span>Plagiarised content</span>
                        </div>
                        <div className="ai-detector-summary">
                          <p className="ai-detector-verdict">{aiDetectionReport.verdict}</p>
                          <p>
                            {aiDetectionReport.totalWords} word{aiDetectionReport.totalWords === 1 ? "" : "s"}, {aiDetectionReport.totalSentences} sentence{aiDetectionReport.totalSentences === 1 ? "" : "s"} analysed.
                          </p>
                          {aiDetectionReport.lowConfidence && (
                            <p className="ai-detector-note">Short document (under 50 words or fewer than 3 sentences) — treat this result with extra caution.</p>
                          )}
                        </div>
                      </div>

                    </>
                  )}
                </div>
              )}

              {mode !== "ai-detector" && renderResultLines(result)}

            </div>

          </section>
        )}

        {/* =================================================
            LECTURE TRANSCRIPTION
        ================================================= */}
        <section className="transcription-section" id="transcribing-section">
          <div className="transcription-heading">
            <span className="transcription-kicker">AUDIO TO TEXT</span>
            <h2>🎙️ Lecture Transcribing</h2>
            <p>Upload audio/video/recording file & convert it into text.</p>
          </div>
          <div
            className={`transcription-card${isDraggingTranscription ? " transcription-card-dragging" : ""}`}
            onDragEnter={handleTranscriptionDragOver}
            onDragOver={handleTranscriptionDragOver}
            onDragLeave={handleTranscriptionDragLeave}
            onDrop={handleTranscriptionDrop}
          >
            <input
              ref={transcriptionInputRef}
              className="transcription-file-input"
              type="file"
              accept=".mp3,.mp4,.mpeg,.mpga,.m4a,.wav,.webm,.ogg,.flac,audio/*,video/mp4,video/webm"
              onChange={handleTranscriptionFileChange}
              disabled={transcriptionLoading}
            />
            <button type="button" className="transcription-choose-button" onClick={() => transcriptionInputRef.current?.click()} disabled={transcriptionLoading}>
              <span aria-hidden="true">📁</span>
              {transcriptionFile ? "Choose another file" : "Choose audio or video"}
            </button>
            <p className="transcription-formats">MP3, MP4, MPEG, M4A, WAV, WebM, OGG or FLAC · Up to 100MB size. You can also drag &amp; drop a file here.</p>

            <div className="transcription-language-select" style={{ display: "flex", flexDirection: "column", gap: "6px", margin: "2px 0 4px" }}>
              <label htmlFor="transcription-language" style={{ fontWeight: 600, fontSize: "0.9rem" }}>Select language:</label>
              <select
                id="transcription-language"
                value={transcriptionSourceLanguage}
                onChange={(event) => setTranscriptionSourceLanguage(event.target.value)}
                disabled={transcriptionLoading}
                style={{
                  padding: "8px 10px",
                  borderRadius: "8px",
                  border: "1px solid rgba(255,255,255,0.2)",
                  background: "#0f1b3d",
                  color: "#e8eeff",
                  fontSize: "0.9rem",
                  width: "250px",
                  maxWidth: "100%",
                  boxSizing: "border-box"
                }}
              >
                <option value="auto">Auto-detect</option>
                <option value="urdu">Urdu</option>
                <option value="english">English</option>
                <option value="arabic">Arabic</option>
                <option value="hindi">Hindi</option>
                <option value="mixed">Mixed languages</option>
              </select>
            </div>

            {transcriptionFile && (
              <div className="transcription-selected-file">
                <span aria-hidden="true">🎧</span>
                <div>
                  <strong>{transcriptionFile.name}</strong>
                  <small>{(transcriptionFile.size / (1024 * 1024)).toFixed(2)} MB</small>
                </div>
                <button type="button" onClick={() => {
                  setTranscriptionFile(null);
                  setTranscriptionError("");
                  setTranscriptionNotice("");
                  setTranscriptionText("");
                  setTranscriptionLanguage("");
                  setTranscriptionProgress("");
                }} disabled={transcriptionLoading} aria-label="Remove selected file">×</button>
              </div>
            )}

            <button type="button" className="transcription-submit-button" onClick={transcribeLecture} disabled={!transcriptionFile || transcriptionLoading}>
              {transcriptionLoading ? "Transcribing..." : "Transcribe"}
            </button>
            {transcriptionLoading && (
              <div className="transcription-progress" role="status">
                <span className="transcription-spinner" />
                <span>{transcriptionProgress || "Recognizing speech and detecting transcript language…"}</span>
              </div>
            )}
            {transcriptionError && <div className="transcription-message error" role="alert">{transcriptionError}</div>}
            {transcriptionNotice && <div className="transcription-message success" role="status">{transcriptionNotice}</div>}

            {transcriptionText && (
              <div className="transcription-result">
                <div className="transcription-result-header">
                  <div>
                    <span className="transcription-kicker">YOUR TRANSCRIPT</span>
                    <h3>Transcript is ready:</h3>
                  </div>
                  <div className="transcription-result-actions">
                    <button type="button" className="transcription-secondary-button" onClick={copyTranscription}>Copy📋</button>
                    <button type="button" className="transcription-secondary-button" onClick={downloadTranscription}><svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 24 24" height="14px" width="14px" fill="currentColor"><path d="M4,22V20H20v2H4Zm8-4L5,9H9V2h6V9h4l-7,9Zm0-3.25L14.9,11H13V4H11v7H9.1L12,14.75ZM12,11Z" /></svg>TXT</button>
                  </div>
                </div>
                <textarea
                  className="transcription-output"
                  value={transcriptionText}
                  onChange={(event) => setTranscriptionText(event.target.value)}
                  aria-label="Editable lecture transcript"
                  dir={RTL_TRANSCRIPTION_LANGUAGES.includes(transcriptionLanguage) ? "rtl" : "auto"}
                  spellCheck="false"
                />
              </div>
            )}
          </div>
        </section>


      </main>

      {/* ==================================================
          GENERATED STUDY SECTIONS
          Keep generated UI aligned with the main app width.
      ================================================== */}

      <div className="generated-study-sections">

        {/* ==================================================
          FLASHCARDS
      ================================================== */}

        {flashcards.length > 0 && (
          <section
            className="flashcards-section generated-section-with-close"
            id="flashcards-section"
            style={{ position: "relative" }}
          >
            <button
              type="button"
              className="generated-section-close-button generated-section-close-top-right"
              aria-label="Close flashcards"
              title="Close flashcards"
              style={{
                position: "absolute",
                top: "14px",
                right: "14px",
                zIndex: 20,
                width: "36px",
                height: "36px",
                minWidth: "36px",
                padding: 0,
                display: "flex",
                alignItems: "center",
                justifyContent: "center",
                borderRadius: "50%",
                border: "1px solid rgba(147, 197, 253, 0.55)",
                background: "linear-gradient(145deg, rgba(59, 130, 246, 0.28), rgba(30, 64, 175, 0.42))",
                color: "#ffffff",
                fontSize: "24px",
                fontWeight: 400,
                lineHeight: 1,
                cursor: "pointer",
                boxShadow: "0 4px 14px rgba(0, 0, 0, 0.22)",
                backdropFilter: "blur(8px)"
              }}
              onClick={() => {
                if (openedFromHistory) {
                  closeOpenedHistoryContent();
                } else {
                  setFlashcards([]);
                  setFlashcardIndex(0);
                  setFlashcardFlipped(false);
                  setFlashcardsSaved(false);
                }
              }}
            >×</button>

            <div className="flashcards-header">
              <div>
                <span className="result-icon">📚</span>
                <div>
                  <h2>Flashcards</h2>
                  <small>
                    Tap the card to reveal the answer
                  </small>
                </div>
              </div>

              <div className="generated-header-actions">
                {!openedFromHistory && (
                <button
                  type="button"
                  className="save-history-button"
                  onClick={handleSaveFlashcards}
                  title={flashcardsSaved ? "Saved to history" : "Save these flashcards to history"}
                  disabled={flashcardsSaved || !flashcards.length}
                >
                  {flashcardsSaved ? "✓ Saved" : "💾 Save"}
                </button>
                )}
                <button
                  type="button"
                  className="secondary-button"
                  onClick={handleGenerateFlashcards}
                  disabled={flashcardsLoading}
                >
                  {flashcardsLoading
                    ? "⏳ Generating..."
                    : "🔄 Regenerate"}
                </button>
              </div>
            </div>

            <div className="flashcard-progress">
              Card {flashcardIndex + 1} of {flashcards.length}
            </div>

            <button
              type="button"
              className={`flashcard ${flashcardFlipped ? "is-flipped" : ""}`}
              onClick={handleFlipFlashcard}
              aria-label="Flip flashcard"
            >
              <div className="flashcard-inner">

                <div className="flashcard-face flashcard-front">
                  <span className="flashcard-label">
                    QUESTION
                  </span>

                  <p>
                    {flashcards[flashcardIndex]?.front}
                  </p>

                  <small>
                    Click to reveal answer
                  </small>
                </div>

                <div className="flashcard-face flashcard-back">
                  <span className="flashcard-label">
                    ANSWER
                  </span>

                  <p>
                    {flashcards[flashcardIndex]?.back}
                  </p>

                  <small>
                    Click to see the question
                  </small>
                </div>

              </div>
            </button>

            <div className="flashcard-controls">

              <button
                type="button"
                className="secondary-button"
                onClick={handlePreviousFlashcard}
                disabled={flashcardIndex === 0}
              >
                ← Previous
              </button>

              <button
                type="button"
                className="secondary-button"
                onClick={handleFlipFlashcard}
              >
                🔄 Flip
              </button>

              <button
                type="button"
                className="secondary-button"
                onClick={handleNextFlashcard}
                disabled={
                  flashcardIndex === flashcards.length - 1
                }
              >
                Next →
              </button>

            </div>

          </section>
        )}

        {/* ==================================================
          MIND MAP
      ================================================== */}

        {mindmap && (
          <section
            className="mindmap-section generated-section-with-close"
            id="mindmap-section"
            style={{ position: "relative" }}
          >
            <button
              type="button"
              className="generated-section-close-button generated-section-close-top-right"
              aria-label="Close mind map"
              title="Close mind map"
              style={{
                position: "absolute",
                top: "14px",
                right: "14px",
                zIndex: 20,
                width: "36px",
                height: "36px",
                minWidth: "36px",
                padding: 0,
                display: "flex",
                alignItems: "center",
                justifyContent: "center",
                borderRadius: "50%",
                border: "1px solid rgba(147, 197, 253, 0.55)",
                background: "linear-gradient(145deg, rgba(59, 130, 246, 0.28), rgba(30, 64, 175, 0.42))",
                color: "#ffffff",
                fontSize: "24px",
                fontWeight: 400,
                lineHeight: 1,
                cursor: "pointer",
                boxShadow: "0 4px 14px rgba(0, 0, 0, 0.22)",
                backdropFilter: "blur(8px)"
              }}
              onClick={() => {
                if (openedFromHistory) {
                  closeOpenedHistoryContent();
                } else {
                  setMindmap(null);
                }
              }}
            >×</button>

            <div className="mindmap-header">
              <div>
                <span className="result-icon">🧠</span>
                <div>
                  <h2>Mind Map</h2>
                  <small>
                    {mindmap.topic}
                  </small>
                </div>
              </div>

              <div className="mindmap-header-actions">
                <button
                  type="button"
                  className="secondary-button"
                  onClick={handleGenerateMindmap}
                  disabled={mindmapLoading}
                >
                  {mindmapLoading
                    ? "⏳ Generating..."
                    : "🔄 Regenerate"}
                </button>
                <button
                  type="button"
                  className="secondary-button"
                  onClick={handleDownloadMindmapPng}
                  disabled={mindmapLoading || mindmapDownloading}
                >
                  {mindmapDownloading
                    ? "Downloading…"
                    : "⬇️ Download PNG"}
                </button>
              </div>
            </div>

            <Suspense fallback={<LazyPageFallback />}>
              <MindMap ref={mindmapDownloadRef} tree={mindmap} />
            </Suspense>

          </section>
        )}

        {/* ==================================================
          TEST CONCEPTS
      ================================================== */}

        {testQuestions.length > 0 && (
          <section className="test-concepts-section generated-section-with-close" id="test-concepts-section" style={{ position: "relative" }}>
            <button
              type="button"
              className="generated-section-close-button generated-section-close-top-right"
              aria-label="Close test concepts"
              title="Close test concepts"
              style={{
                position: "absolute",
                top: "14px",
                right: "14px",
                zIndex: 20,
                width: "36px",
                height: "36px",
                minWidth: "36px",
                padding: 0,
                display: "flex",
                alignItems: "center",
                justifyContent: "center",
                borderRadius: "50%",
                border: "1px solid rgba(147, 197, 253, 0.55)",
                background: "linear-gradient(145deg, rgba(59, 130, 246, 0.28), rgba(30, 64, 175, 0.42))",
                color: "#ffffff",
                fontSize: "24px",
                fontWeight: 400,
                lineHeight: 1,
                cursor: "pointer",
                boxShadow: "0 4px 14px rgba(0, 0, 0, 0.22)",
                backdropFilter: "blur(8px)"
              }}
              onClick={() => {
                if (openedFromHistory) {
                  closeOpenedHistoryContent();
                } else {
                  setTestQuestions([]);
                  setTestAnswers({});
                  setTestIndex(0);
                  setTestStarted(false);
                  setTestFinished(false);
                  setTestTimeLeft(0);
                  setTestTotalSeconds(0);
                  setTestScore(0);
                  setTestSaved(false);
                }
              }}
            >×</button>
            <div className="test-concepts-header">
              <div>
                <span className="section-kicker">EXAM SIMULATION</span>
                <h2>Test concepts</h2>
                <p>Timed multiple-choice questions generated from your study material.</p>
              </div>
              <div className="generated-header-actions">
                {!openedFromHistory && (
                <button
                  type="button"
                  className="save-history-button"
                  onClick={handleSaveTest}
                  title={testSaved ? "Saved to history" : "Save this test to history"}
                  disabled={testSaved || !testQuestions.length}
                >
                  {testSaved ? "✓ Saved" : "💾 Save"}
                </button>
                )}
                <button
                  type="button"
                  className="secondary-button"
                  onClick={handleGenerateTest}
                  disabled={testLoading}
                >
                  {testLoading ? "Generating..." : "Regenerate test"}
                </button>
              </div>
            </div>

            {!testStarted && !testFinished && (
              <div className="test-start-card">
                <div className="test-start-icon">⏱️</div>
                <h3>{testQuestions.length} MCQs • {Math.round(testTotalSeconds / 60)} minutes</h3>
                <p>Choose one answer for each question. Your result is shown after you submit or the timer expires.</p>
                <button type="button" className="generate-button" onClick={startTest}>Start Test</button>
              </div>
            )}

            {testStarted && !testFinished && testQuestions[testIndex] && (
              <div className="test-question-card">
                <div className="test-progress-row">
                  <span>Question {testIndex + 1} of {testQuestions.length}</span>
                  <strong className={testTimeLeft <= 60 ? "test-timer danger" : "test-timer"}>
                    ⏱ {formatTestTime(testTimeLeft)}
                  </strong>
                </div>

                <div className="test-progress-track">
                  <span style={{ width: `${((testIndex + 1) / testQuestions.length) * 100}%` }} />
                </div>

                <h3>{testQuestions[testIndex].question}</h3>

                <div className="test-options">
                  {(Array.isArray(testQuestions[testIndex].options) ? testQuestions[testIndex].options : []).map((option, optionIndex) => {
                    const selected = testAnswers[testIndex] === option;
                    return (
                      <button
                        type="button"
                        key={optionIndex}
                        className={selected ? "test-option selected" : "test-option"}
                        onClick={() => selectTestAnswer(option)}
                      >
                        <span>{String.fromCharCode(65 + optionIndex)}</span>
                        {option}
                      </button>
                    );
                  })}
                </div>

                <div className="test-navigation-buttons">
                  {testIndex < testQuestions.length - 1 && (
                    <button
                      type="button"
                      className="generate-button test-next-button"
                      onClick={nextTestQuestion}
                      disabled={!testAnswers[testIndex]}
                    >
                      Next Question →
                    </button>
                  )}

                  <button
                    type="button"
                    className="generate-button test-submit-button"
                    onClick={() => {
                      const unanswered =
                        testQuestions.length - Object.keys(testAnswers).length;

                      const message =
                        unanswered > 0
                          ? `You have ${unanswered} unanswered question${unanswered === 1 ? "" : "s"
                          }. Are you sure you want to submit?`
                          : "Are you sure you want to submit your test?";

                      if (window.confirm(message)) {
                        finishTest();
                      }
                    }}
                  >
                    Submit Test
                  </button>
                </div>
              </div>
            )}

            {testFinished && (
              <div className="test-result-card">
                <div className="test-result-icon">🏆</div>
                <span className="section-kicker">TEST COMPLETE</span>
                <h3>{testScore} / {testQuestions.length}</h3>
                <p className="test-percentage">{Math.round((testScore / testQuestions.length) * 100)}%</p>
                <p>You completed the Test concepts exam.</p>
                <div className="test-result-actions">
                  <button type="button" className="generate-button" onClick={startTest}>Retake Test</button>
                  <button type="button" className="secondary-button" onClick={handleGenerateTest}>Generate New Test</button>
                </div>
              </div>
            )}
          </section>
        )}

      </div>

      {/* ==================================================
          GAMES PANEL
      ================================================== */}

      {
        gamesOpen && (
          <div className="games-overlay" role="dialog" aria-modal="true" aria-label="StudyQue games">
            <div className="games-panel">
              <button
                type="button"
                className="games-panel-close"
                onClick={() => {
                  setGamesOpen(false);
                  setGuessGameStarted(false);
                  setBalloonGameStarted(false);
                  setBalloons([]);
                }}
                aria-label="Close games"
                title="Close games"
              >
                ×
              </button>

              <div className="games-panel-heading">
                <span className="section-kicker">FUN ZONE</span>
                <h2>🎮 StudyQue Games</h2>
                <p>Take a quick break and have some fun while learning.</p>
              </div>

              <div className="games-grid">

                <section className="guess-word-game" id="guess-word-game">
                  <button
                    type="button"
                    className="guess-word-close-button"
                    onClick={() => {
                      setGuessGameStarted(false);
                      setGuessGameStatus("idle");
                      setGuessMessage("");
                      setGuessInput("");
                      setGuessedLetters([]);
                    }}
                    aria-label="Close Guess the Word game"
                    title="Close game"
                  >
                    ×
                  </button>

                  <div className="guess-word-game-header">
                    <span className="section-kicker">FUN ZONE</span>
                    <h2>🎯 Guess the Word</h2>
                    <p>Guess the hidden word one character at a time.</p>
                  </div>

                  <div className="guess-word-board">
                    <div className="guess-word-blanks" aria-label="Hidden word">
                      {guessGameStarted ? guessWord.split("").map((character, index) => (
                        <span key={`${character}-${index}`} className="guess-word-letter">
                          {guessedLetters.includes(character) ? character : "_"}
                        </span>
                      )) : "_ _ _ _ _"}
                    </div>

                    <div className="guess-word-tries">
                      {guessGameStarted ? `Tries: ${guessTries}` : "Start a game to begin"}
                    </div>

                    <button type="button" className="guess-word-start-button" onClick={startGuessWordGame}>
                      {guessGameStarted ? "🔄 New Word" : "▶ Start Game"}
                    </button>

                    {guessGameStarted && guessGameStatus === "playing" && (
                      <button
                        type="button"
                        className="guess-word-reveal-button"
                        onClick={handleRevealGuessWord}
                      >
                        👀 Reveal Word
                      </button>
                    )}

                    {guessGameStarted && guessGameStatus === "playing" && (
                      <>
                        <label className="guess-word-input-label" htmlFor="guess-word-input">Enter a character</label>
                        <div className="guess-word-input-row">
                          <input id="guess-word-input" type="text" inputMode="lowercase" autoComplete="off" maxLength={1} value={guessInput}
                            onChange={(event) => setGuessInput(event.target.value.toLowerCase().replace(/[^a-z]/g, ""))}
                            onKeyDown={handleGuessInputKeyDown} placeholder="a" aria-label="Enter one lowercase English character" />
                          <button type="button" className="guess-word-submit-button" onClick={handleGuessLetter} disabled={!guessInput}>Guess</button>
                        </div>
                      </>
                    )}

                    {guessMessage && <div className={`guess-word-message ${guessGameStatus}`} role="status">{guessMessage}</div>}

                    {(guessGameStatus === "won" || guessGameStatus === "lost") && (
                      <button type="button" className="guess-word-play-again" onClick={startGuessWordGame}>🎮 Play Again</button>
                    )}
                  </div>
                </section>


                {/* ==================================================
          BALLOON LETTER GAME
      ================================================== */}

                <section
                  className="balloon-letter-game"
                  id="balloon-letter-game"
                >
                  <div className="balloon-game-header">
                    <span className="section-kicker">FUN ZONE</span>
                    <h2>🎈 Catch the Letter</h2>
                    <p>Click the balloon that matches the target letter.</p>
                  </div>

                  {!balloonGameStarted ? (
                    <div className="balloon-game-start-panel">
                      <div className="balloon-preview">🎈 🎈 🎈</div>

                      <button
                        type="button"
                        className="balloon-start-button"
                        onClick={startBalloonGame}
                      >
                        ▶ Start Game
                      </button>
                    </div>
                  ) : (
                    <div className="balloon-game-board">
                      <button
                        type="button"
                        className="balloon-close-button"
                        onClick={closeBalloonGame}
                        aria-label="Close Catch the Letter game"
                        title="Close game"
                      >
                        ×
                      </button>

                      <div className="balloon-game-top">
                        <div>
                          <span className="balloon-target-label">TARGET</span>
                          <strong className="balloon-target-letter">
                            {balloonTargetLetter.toUpperCase()}
                          </strong>
                        </div>

                        <div className="balloon-score">
                          ⭐ {balloonScore}
                        </div>
                      </div>

                      <div
                        className="balloon-falling-area"
                        onAnimationEnd={handleBalloonRoundEnd}
                      >
                        <div className="balloon-bottom-line" />

                        {balloons.map((balloon) => (
                          <button
                            key={balloon.id}
                            type="button"
                            className={`falling-balloon ${balloon.status}`}
                            style={{
                              left: `${balloon.left}%`,
                              animationDelay: `${balloon.delay}s`,
                              animationDuration: `${balloon.duration}s`,
                            }}
                            onClick={() => handleBalloonClick(balloon)}
                            disabled={balloon.status !== "falling"}
                            aria-label={`Balloon letter ${balloon.letter}`}
                          >
                            {balloon.status === "wrong"
                              ? "×"
                              : balloon.letter.toUpperCase()}
                          </button>
                        ))}
                      </div>

                      <div className="balloon-game-message">
                        {balloonGameMessage ||
                          `Find the ${balloonTargetLetter.toUpperCase()} balloon!`}
                      </div>
                    </div>
                  )}
                </section>

              </div>
            </div>
          </div>
        )
      }

      {/* ==================================================
          AI ORAL EXAM
      ================================================== */}

      {oralUnsupported && (
        <section className="sf2-oral-unsupported" role="alert">
          <h2>🎙️ Oral Exam needs speech recognition</h2>
          <p>
            Your browser does not support speech recognition, so the Oral
            Exam cannot listen to your answers here. Please open StudyQue
            in <strong>Google Chrome</strong> or <strong>Microsoft Edge</strong> —
            on desktop or Android — to use the Oral Exam. Summaries, quizzes,
            flashcards, and all other features work in this browser.
          </p>
          <button type="button" onClick={() => setOralUnsupported(false)}>
            Dismiss
          </button>
        </section>
      )}

      {
        oralExam.active && (
          <section className="oral-exam-section" id="oral-exam-section">
            <div className="oral-exam-header">
              <div>
                <span className="section-kicker">AI ORAL TEST</span>
                <h2>🎙️ Oral Exam</h2>
                <p>Listen to the question, then answer naturally using your voice. There is no text answer box.</p>
              </div>
              <button type="button" className="oral-close-button" onClick={handleStopOralExam} aria-label="Close oral exam">✕</button>
            </div>

            <div className="oral-exam-card">
              <div className="oral-exam-progress">
                <span>Question {oralExam.questionNumber} of {oralExam.totalQuestions}</span>
                <strong>Score: {oralExam.score}</strong>
              </div>

              <div className="oral-question-box">
                <span className="oral-ai-icon"><img src={AGENT_ICON_DATA_URI} alt="StudyQue" /></span>
                <p dir={oralExam.language === "arabic" || oralExam.language === "urdu" ? "rtl" : "ltr"}>{oralExam.question}</p>
              </div>

              <div className="oral-status">
                {oralExam.status === "listening" && <><span className="oral-mic-pulse">🎙️</span><strong>Listening to your answer...</strong></>}
                {oralExam.status === "evaluating" && <><span>🧠</span><strong>AI is checking your answer...</strong></>}
                {oralExam.status === "feedback" && <><span>💬</span><strong>{oralExam.feedback}</strong></>}
                {oralExam.status === "waiting" && <><span>🎙️</span><strong>Your turn — speak your answer.</strong></>}
                {oralExam.status === "error" && <><span>⚠️</span><strong>Microphone recognition stopped. Try again.</strong></>}
              </div>

              <div className="oral-exam-controls">
                <button type="button" className={oralExam.listening ? "oral-mic-button listening" : "oral-mic-button"} onClick={startOralListening} disabled={oralExam.listening || oralExam.status === "evaluating"}>
                  {oralExam.listening ? "🎙️ Listening..." : "🎙️ Speak Answer"}
                </button>
                <button type="button" className="secondary-button" onClick={handleRepeatOralQuestion} disabled={oralExam.listening || oralExam.status === "evaluating"}>🔊 Repeat Question</button>
              </div>

              <small className="oral-exam-language">Language: {oralExam.language === "urdu" ? "Urdu" : oralExam.language === "arabic" ? "Arabic" : oralExam.language === "mixed" ? "Mixed" : "English"}</small>
            </div>
          </section>
        )
      }

      {/* ==================================================
          CHAT POPUP
      ================================================== */}

      {
        chatOpen && (
          <div className="chatbot-popup">

            {/* CHAT HEADER */}

            <div className="chatbot-popup-header">

              <div className="chatbot-popup-title">

                <span className="popup-robot-icon">
                  <img src={AGENT_ICON_DATA_URI} alt="StudyQue" />
                </span>

                <div>

                  <strong>
                    StudyQue
                  </strong>

                  <small>
                    Ask from your material
                  </small>

                </div>

              </div>

              <button
                type="button"
                className="chatbot-close-button"
                onClick={() =>
                  setChatOpen(false)
                }
                aria-label="Close chatbot"
              >
                ×
              </button>

            </div>

            {/* MATERIAL STATUS */}

            <div
              className={
                materialReady
                  ? "chat-material-status ready"
                  : "chat-material-status"
              }
            >

              {materialReady
                ? "✓ Study material is ready"
                : "Upload or paste study material first"}

            </div>

            {/* CHAT MESSAGES */}

            <div
              className="chat-messages"
              ref={chatMessagesRef}
            >

              {chatMessages.length ===
                0 && (
                  <div className="chat-welcome">

                    <div className="chat-welcome-icon">
                      ✨
                    </div>

                    <h3>
                      Ask me anything
                    </h3>

                    <p>
                      Hi! I'm StudyQue,
                      your AI-powered study
                      assistant. You can ask me
                      questions about your
                      uploaded or pasted study
                      material, and I'll do my
                      best to help you
                      understand it better.
                    </p>

                  </div>
                )}

              {chatMessages.map(
                (message, index) => {
                  const isRTL =
                    message.language ===
                    "urdu" ||
                    message.language ===
                    "arabic";

                  return (
                    <div
                      key={index}
                      className={
                        message.role ===
                          "user"
                          ? "chat-message user-message"
                          : "chat-message assistant-message"
                      }
                      dir={
                        isRTL
                          ? "rtl"
                          : "ltr"
                      }
                    >

                      <div className="message-avatar">

                        {message.role ===
                          "user"
                          ? "👤"
                          : <img src={AGENT_ICON_DATA_URI} alt="StudyQue" />}

                      </div>

                      <div className="message-content">

                        {renderResultLines(message.content)}

                      </div>

                    </div>
                  );
                }
              )}

              {/* THINKING */}

              {chatLoading && (
                <div className="chat-message assistant-message">

                  <div className="message-avatar">
                    <img src={AGENT_ICON_DATA_URI} alt="StudyQue" />
                  </div>

                  <div className="message-content">

                    <p>
                      Thinking...
                    </p>

                  </div>

                </div>
              )}

            </div>

            {/* CHAT INPUT */}

            <form
              className="chat-input-form"
              onSubmit={
                handleChatSubmit
              }
            >

              <input
                type="text"
                value={chatQuestion}
                onChange={(event) =>
                  setChatQuestion(
                    event.target.value
                  )
                }
                placeholder={
                  materialReady
                    ? "Ask a question..."
                    : "Upload material first..."
                }
                disabled={
                  !materialReady ||
                  chatLoading
                }
              />

              <button
                type="submit"
                disabled={
                  !materialReady ||
                  chatLoading ||
                  !chatQuestion.trim()
                }
              >

                {chatLoading
                  ? "..."
                  : "➤"}

              </button>

            </form>

          </div>
        )
      }
      <CookieConsent onPrivacy={() => setAppView("privacy")} />


      {/* ==================================================
          FOOTER
      ================================================== */}

      <RichFooter
        loggedIn
        onTool={handleFooterTool}
        onPricing={() => setAppView("plans")}
        onFeatures={() => goToFooterMode("summary")}
        onFeedback={() => setFeedbackOpen(true)}
        onPrivacy={() => setAppView("privacy")}
        onTerms={() => setAppView("terms")}
        onAbout={() => setAppView("about")}
        onHistory={goToFooterHistory}
      />

      {
        showGoUp && (
          <button
            className="go-up-button"
            onClick={
              scrollToTop
            }
            aria-label="Go to top"
            title="Go to top"
          >
            ⇧
          </button>
        )
      }

    </div >
  );
}

export default App;
