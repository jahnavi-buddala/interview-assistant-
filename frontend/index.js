// ========== CONFIG ==========

// - Served by the local Flask backend (port 5000): same origin.
// - Opened locally another way (file://, localhost dev server): local backend.
// - Deployed (e.g. Vercel): window.API_BASE_URL from config.js (the Render URL).
const isLocalPage =
    location.protocol === "file:" || ["localhost", "127.0.0.1", ""].includes(location.hostname);
const API_BASE = (() => {
    if (location.protocol.startsWith("http") && location.port === "5000") return "";
    if (isLocalPage || !window.API_BASE_URL) return "http://127.0.0.1:5000";
    return window.API_BASE_URL.replace(/\/+$/, "");
})();

// Each browser tab gets its own interview session on the server
const SESSION_ID = (() => {
    const make = () =>
        (window.crypto && crypto.randomUUID)
            ? crypto.randomUUID()
            : Date.now().toString(36) + Math.random().toString(36).slice(2);
    try {
        let id = sessionStorage.getItem("interviewSessionId");
        if (!id) {
            id = make();
            sessionStorage.setItem("interviewSessionId", id);
        }
        return id;
    } catch (e) {
        return make();
    }
})();

function apiFetch(url, options = {}) {
    const headers = Object.assign({}, options.headers, { "X-Session-Id": SESSION_ID });
    return fetch(url, Object.assign({}, options, { headers }));
}

// Free Render instances sleep when idle; start waking it as soon as the page loads.
fetch(`${API_BASE}/health`).catch(() => {});

const startInterviewApiUrl = `${API_BASE}/start-interview`;
const submitAnswerApiUrl = `${API_BASE}/submit-answer`;
const getFeedbackApiUrl = `${API_BASE}/get-feedback`;


// ========== GLOBAL STATE ==========

let mediaRecorder = null;
let mediaStream = null;
let recordingChunks = [];
let recordedBlob = null;
let recordedExt = "webm";
let currentSubject = null;
let isSpeaking = false;
let isBusy = false;
let currentAudio = null;
let currentAudioUrl = null;
// Incremented on every reset so responses from an abandoned interview are ignored
let sessionToken = 0;


// ========== DOM ELEMENTS ==========

const welcomeState = document.getElementById("welcomeState");
const interviewState = document.getElementById("interviewState");
const subjectBtns = document.querySelectorAll(".subject-btn");
const subjectBadge = document.getElementById("subjectBadge");
const subjectIcon = document.getElementById("subjectIcon");
const questionNum = document.getElementById("questionNum");
const speakingBubble = document.getElementById("speakingBubble");
const questionText = document.getElementById("questionText");
const startInterviewBtn = document.getElementById("startInterviewBtn");
const recordBtn = document.getElementById("recordBtn");
const micIcon = document.getElementById("micIcon");
const stopIcon = document.getElementById("stopIcon");
const recordingStatus = document.getElementById("recordingStatus");
const submitBtn = document.getElementById("submitBtn");
const endInterviewBtn = document.getElementById("endInterviewBtn");
const feedbackSection = document.getElementById("feedbackSection");
const getFeedbackArea = document.getElementById("getFeedbackArea");
const getFeedbackBtn = document.getElementById("getFeedbackBtn");
const feedbackContent = document.getElementById("feedbackContent");
const feedbackSubject = document.getElementById("feedbackSubject");
const scoreCircle = document.getElementById("scoreCircle");
const scoreValue = document.getElementById("scoreValue");
const feedbackText = document.getElementById("feedbackText");
const improvementText = document.getElementById("improvementText");
const newInterviewBtn = document.getElementById("newInterviewBtn");

const iconMap = {
    "Self Introduction": "fas fa-user text-blue-400",
    "Generative AI": "fas fa-brain text-purple-400",
    "Python": "fab fa-python text-yellow-400",
    "English": "fas fa-language text-green-400",
    "HTML": "fab fa-html5 text-orange-400",
    "CSS": "fab fa-css3-alt text-blue-400"
};


// ========== UI STATE FUNCTIONS ==========

function setStatus(text) {
    recordingStatus.textContent = text;
}

function showInterviewPanel(subject) {
    currentSubject = subject;

    subjectBtns.forEach((btn) => {
        btn.classList.toggle("active", btn.dataset.subject === subject);
    });

    welcomeState.classList.add("hidden");
    interviewState.classList.remove("hidden");
    feedbackSection.classList.add("hidden");

    subjectBadge.textContent = subject;
    subjectIcon.className = (iconMap[subject] || "fas fa-comments text-gray-400") + " text-2xl";
    questionNum.textContent = "1";

    hideSpeakingBubble();
    setQuestionText("");
    startInterviewBtn.classList.remove("hidden");
    startInterviewBtn.disabled = false;
    recordBtn.classList.add("hidden");
    recordBtn.disabled = true;
    submitBtn.disabled = true;
    submitBtn.classList.add("hidden");
    endInterviewBtn.disabled = true;
    setStatus("Click Start Interview to begin");
}

function updateQuestionNumber(number) {
    questionNum.textContent = number;
}

function setQuestionText(text) {
    questionText.textContent = text || "";
    questionText.classList.toggle("hidden", !text);
}

function showSpeakingBubble() {
    speakingBubble.classList.remove("hidden");
}

function hideSpeakingBubble() {
    speakingBubble.classList.add("hidden");
}

function setRecordButtonIdle() {
    recordBtn.classList.remove("bg-red-500", "text-white", "recording-active");
    recordBtn.classList.add("bg-zinc-800/80", "text-gray-400");
    micIcon.classList.remove("hidden");
    stopIcon.classList.add("hidden");
}

function enableRecording() {
    isBusy = false;
    recordBtn.disabled = false;
    endInterviewBtn.disabled = false;
    setStatus("Click the mic to record your answer");
}

function disableRecording() {
    recordBtn.disabled = true;
    submitBtn.disabled = true;
    submitBtn.classList.add("hidden");
}

function showFeedbackSection() {
    isBusy = false;
    feedbackSection.classList.remove("hidden");
    getFeedbackArea.classList.remove("hidden");
    feedbackContent.classList.add("hidden");
    getFeedbackBtn.textContent = "Get Feedback";
    getFeedbackBtn.disabled = false;
    endInterviewBtn.disabled = true;
    disableRecording();
    setStatus("Interview ended");
    hideSpeakingBubble();
    feedbackSection.scrollIntoView({ behavior: "smooth", block: "start" });
}

function displayFeedback(data) {
    const score = Math.max(0, Math.min(5, Number(data.candidate_score) || 0));
    feedbackSubject.textContent = data.subject || currentSubject;
    scoreValue.textContent = score;

    const offset = 301.6 - (score / 5) * 301.6;
    scoreCircle.style.strokeDashoffset = offset;

    feedbackText.textContent = data.feedback || "No feedback available";
    improvementText.textContent = data.areas_of_improvement || "No suggestions available";

    getFeedbackArea.classList.add("hidden");
    feedbackContent.classList.remove("hidden");
}

function stopAudio() {
    if (currentAudio) {
        currentAudio.onended = null;
        currentAudio.onerror = null;
        currentAudio.pause();
        currentAudio = null;
    }
    if (currentAudioUrl) {
        URL.revokeObjectURL(currentAudioUrl);
        currentAudioUrl = null;
    }
}

function releaseMic() {
    if (mediaRecorder && mediaRecorder.state !== "inactive") {
        mediaRecorder.onstop = null;
        mediaRecorder.stop();
    }
    if (mediaStream) {
        mediaStream.getTracks().forEach((track) => track.stop());
        mediaStream = null;
    }
    mediaRecorder = null;
}

function resetToWelcome() {
    sessionToken++;
    currentSubject = null;
    isSpeaking = false;
    isBusy = false;
    releaseMic();
    recordingChunks = [];
    recordedBlob = null;
    stopAudio();

    subjectBtns.forEach((btn) => btn.classList.remove("active"));

    welcomeState.classList.remove("hidden");
    interviewState.classList.add("hidden");
    feedbackSection.classList.add("hidden");

    setRecordButtonIdle();
    submitBtn.classList.add("hidden");
    hideSpeakingBubble();
    setQuestionText("");

    scoreCircle.style.strokeDashoffset = 301.6;
    getFeedbackBtn.textContent = "Get Feedback";
    getFeedbackBtn.disabled = false;
}


// ========== NETWORK HELPERS ==========

async function readError(response) {
    try {
        const data = await response.json();
        return data.error || `Request failed (${response.status})`;
    } catch (e) {
        return `Request failed (${response.status})`;
    }
}

function decodeHeaderText(value) {
    return (value || "").replace(/\s+/g, " ").trim();
}


// ========== AUDIO FUNCTIONS ==========

function base64ToBytes(line) {
    const binary = atob(line);
    const bytes = new Uint8Array(binary.length);
    for (let i = 0; i < binary.length; i++) bytes[i] = binary.charCodeAt(i);
    return bytes;
}

/**
 * Plays the base64-line MP3 stream from the backend.
 * onEnded is called once playback finishes (or fails), never before.
 */
function handleAudioStream(response, onEnded) {
    const token = sessionToken;
    const reader = response.body.getReader();
    const decoder = new TextDecoder();
    const canStream = window.MediaSource && MediaSource.isTypeSupported("audio/mpeg");

    stopAudio();
    isSpeaking = true;
    recordBtn.disabled = true;
    showSpeakingBubble();
    setStatus("Natalie is speaking...");

    let finished = false;
    const finish = () => {
        if (finished || token !== sessionToken) return;
        finished = true;
        isSpeaking = false;
        hideSpeakingBubble();
        stopAudio();
        onEnded();
    };

    const audio = new Audio();
    currentAudio = audio;
    audio.onended = finish;
    audio.onerror = () => {
        console.error("Audio playback error", audio.error);
        finish();
    };

    const tryPlay = () => {
        audio.play().catch((err) => {
            if (token !== sessionToken) return;
            console.warn("Autoplay blocked:", err);
            setStatus("Click anywhere to hear Natalie");
            document.addEventListener("click", () => {
                if (token === sessionToken && currentAudio === audio) {
                    setStatus("Natalie is speaking...");
                    audio.play().catch(() => finish());
                }
            }, { once: true });
        });
    };

    // Splits the text stream into complete base64 lines, carrying partial lines over.
    let pending = "";
    const takeLines = (text, flush) => {
        pending += text;
        const lines = pending.split("\n");
        pending = flush ? "" : lines.pop();
        const out = [];
        for (const line of lines) {
            const trimmed = line.trim();
            if (!trimmed) continue;
            try {
                out.push(base64ToBytes(trimmed));
            } catch (e) {
                console.error("Base64 decode error:", e);
            }
        }
        return out;
    };

    if (!canStream) {
        // Fallback: buffer everything, then play as a Blob
        const parts = [];
        const pump = ({ done, value }) => {
            if (token !== sessionToken) return reader.cancel();
            if (done) {
                parts.push(...takeLines(decoder.decode(), true));
                currentAudioUrl = URL.createObjectURL(new Blob(parts, { type: "audio/mpeg" }));
                audio.src = currentAudioUrl;
                tryPlay();
                return;
            }
            parts.push(...takeLines(decoder.decode(value, { stream: true }), false));
            return reader.read().then(pump);
        };
        reader.read().then(pump).catch((e) => { console.error(e); finish(); });
        return;
    }

    const mediaSource = new MediaSource();
    currentAudioUrl = URL.createObjectURL(mediaSource);
    audio.src = currentAudioUrl;

    let sourceBuffer = null;
    const queue = [];
    let streamDone = false;

    const pumpQueue = () => {
        if (!sourceBuffer || sourceBuffer.updating) return;
        if (queue.length > 0) {
            try {
                sourceBuffer.appendBuffer(queue.shift());
            } catch (e) {
                console.error("appendBuffer failed:", e);
            }
        } else if (streamDone && mediaSource.readyState === "open") {
            try { mediaSource.endOfStream(); } catch (e) { /* ignore */ }
        }
    };

    mediaSource.addEventListener("sourceopen", () => {
        sourceBuffer = mediaSource.addSourceBuffer("audio/mpeg");
        sourceBuffer.addEventListener("updateend", pumpQueue);
        pumpQueue();
    }, { once: true });

    tryPlay();

    const processChunk = ({ done, value }) => {
        if (token !== sessionToken) return reader.cancel();
        if (done) {
            queue.push(...takeLines(decoder.decode(), true));
            streamDone = true;
            pumpQueue();
            return;
        }
        queue.push(...takeLines(decoder.decode(value, { stream: true }), false));
        pumpQueue();
        return reader.read().then(processChunk);
    };

    reader.read().then(processChunk).catch((e) => {
        console.error("Audio stream error:", e);
        streamDone = true;
        pumpQueue();
    });
}


// ========== RECORDING FUNCTIONS ==========

function pickMimeType() {
    const candidates = ["audio/webm;codecs=opus", "audio/webm", "audio/ogg;codecs=opus", "audio/mp4"];
    return candidates.find((t) => window.MediaRecorder && MediaRecorder.isTypeSupported(t)) || "";
}

async function startRecording() {
    if (!navigator.mediaDevices || !window.MediaRecorder) {
        setStatus("Recording is not supported in this browser");
        return;
    }

    let stream;
    try {
        stream = await navigator.mediaDevices.getUserMedia({ audio: true });
    } catch (err) {
        console.error(err);
        setStatus("Microphone access denied - allow mic access and try again");
        return;
    }

    mediaStream = stream;
    const mimeType = pickMimeType();
    mediaRecorder = mimeType ? new MediaRecorder(stream, { mimeType }) : new MediaRecorder(stream);
    recordingChunks = [];

    mediaRecorder.ondataavailable = (e) => {
        if (e.data.size > 0) recordingChunks.push(e.data);
    };

    mediaRecorder.onstop = () => {
        const type = mediaRecorder.mimeType || mimeType || "audio/webm";
        recordedExt = type.includes("mp4") ? "mp4" : type.includes("ogg") ? "ogg" : "webm";
        recordedBlob = new Blob(recordingChunks, { type });
        stream.getTracks().forEach((track) => track.stop());
        mediaStream = null;
        mediaRecorder = null;

        if (recordedBlob.size === 0) {
            recordedBlob = null;
            setStatus("Nothing was recorded - try again");
            return;
        }
        setStatus("Recording complete - submit or record again");
        submitBtn.classList.remove("hidden");
        submitBtn.disabled = false;
    };

    mediaRecorder.start();

    recordBtn.classList.remove("bg-zinc-800/80", "text-gray-400");
    recordBtn.classList.add("bg-red-500", "text-white", "recording-active");
    micIcon.classList.add("hidden");
    stopIcon.classList.remove("hidden");
    setStatus("Recording... click again to stop");
    submitBtn.classList.add("hidden");
    recordedBlob = null;
    endInterviewBtn.disabled = true;
}

function stopRecording() {
    if (mediaRecorder && mediaRecorder.state !== "inactive") {
        mediaRecorder.stop();
        setRecordButtonIdle();
        endInterviewBtn.disabled = false;
    }
}


// ========== API FUNCTIONS ==========

async function startInterview() {
    const token = sessionToken;
    isBusy = true;
    startInterviewBtn.disabled = true;
    startInterviewBtn.classList.add("hidden");
    recordBtn.classList.remove("hidden");
    recordBtn.disabled = true;
    setStatus("Connecting to Natalie... (the first start can take up to a minute)");

    try {
        const response = await apiFetch(startInterviewApiUrl, {
            method: "POST",
            headers: { "Content-Type": "application/json" },
            body: JSON.stringify({ subject: currentSubject })
        });
        if (token !== sessionToken) return;

        if (!response.ok) throw new Error(await readError(response));

        updateQuestionNumber(response.headers.get("X-Question-Number") || "1");
        setQuestionText(decodeHeaderText(response.headers.get("X-Question-Text")));
        handleAudioStream(response, enableRecording);
    } catch (error) {
        if (token !== sessionToken) return;
        console.error(error);
        isBusy = false;
        setStatus(error instanceof TypeError ? "Backend not connected - is the server running?" : error.message);
        hideSpeakingBubble();
        recordBtn.classList.add("hidden");
        startInterviewBtn.classList.remove("hidden");
        startInterviewBtn.disabled = false;
    }
}

async function submitAnswer() {
    if (!recordedBlob || isBusy) return;
    const token = sessionToken;
    isBusy = true;

    disableRecording();
    endInterviewBtn.disabled = true;
    setStatus("Natalie is thinking...");

    const formData = new FormData();
    formData.append("audio", recordedBlob, `answer.${recordedExt}`);

    try {
        const response = await apiFetch(submitAnswerApiUrl, { method: "POST", body: formData });
        if (token !== sessionToken) return;

        if (!response.ok) throw new Error(await readError(response));

        const isComplete = response.headers.get("X-Interview-Complete") === "true";
        const questionNumber = response.headers.get("X-Question-Number");
        if (questionNumber) updateQuestionNumber(questionNumber);
        setQuestionText(decodeHeaderText(response.headers.get("X-Question-Text")));

        recordedBlob = null;
        recordingChunks = [];

        handleAudioStream(response, () => {
            if (isComplete) {
                showFeedbackSection();
                getFeedback();
            } else {
                enableRecording();
            }
        });
    } catch (error) {
        if (token !== sessionToken) return;
        console.error(error);
        isBusy = false;
        hideSpeakingBubble();
        recordBtn.disabled = false;
        endInterviewBtn.disabled = false;
        // Keep the recording so the user can retry submitting it
        if (recordedBlob) {
            submitBtn.classList.remove("hidden");
            submitBtn.disabled = false;
        }
        setStatus(error instanceof TypeError ? "Connection error - is the server running?" : `Error: ${error.message}`);
    }
}

async function endInterview() {
    if (isBusy) return;
    if (!confirm("End interview and get feedback?")) return;

    releaseMic();
    setRecordButtonIdle();
    stopAudio();
    isSpeaking = false;
    await getFeedback();
}

async function getFeedback() {
    const token = sessionToken;
    showFeedbackSection();
    getFeedbackBtn.textContent = "Generating...";
    getFeedbackBtn.disabled = true;
    setStatus("Generating feedback...");

    try {
        const response = await apiFetch(getFeedbackApiUrl, {
            method: "POST",
            headers: { "Content-Type": "application/json" },
            body: JSON.stringify({})
        });
        if (token !== sessionToken) return;

        const data = await response.json().catch(() => ({}));
        if (!response.ok || !data.success) {
            throw new Error(data.error || `Request failed (${response.status})`);
        }
        displayFeedback(data.feedback);
        setStatus("Interview ended");
    } catch (error) {
        if (token !== sessionToken) return;
        console.error(error);
        getFeedbackBtn.textContent = "Error - Retry";
        getFeedbackBtn.disabled = false;
        setStatus(error instanceof TypeError ? "Connection error - is the server running?" : `Error: ${error.message}`);
    }
}


// ========== EVENT LISTENERS ==========

subjectBtns.forEach((btn) => {
    btn.addEventListener("click", () => {
        if (currentSubject === btn.dataset.subject) return;
        if (currentSubject && isBusy && !confirm("Leave the current interview?")) return;
        resetToWelcome();
        showInterviewPanel(btn.dataset.subject);
    });
});

startInterviewBtn.addEventListener("click", startInterview);

recordBtn.addEventListener("click", () => {
    if (isSpeaking || recordBtn.disabled) return;

    if (mediaRecorder && mediaRecorder.state === "recording") {
        stopRecording();
    } else {
        startRecording();
    }
});

submitBtn.addEventListener("click", submitAnswer);
endInterviewBtn.addEventListener("click", endInterview);
getFeedbackBtn.addEventListener("click", getFeedback);
newInterviewBtn.addEventListener("click", resetToWelcome);
