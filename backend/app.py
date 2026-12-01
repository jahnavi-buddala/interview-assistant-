from flask import Flask, request, jsonify, Response, send_from_directory
from flask_cors import CORS
from dotenv import load_dotenv
from langchain.chat_models import init_chat_model
from langgraph.checkpoint.memory import InMemorySaver
from langchain.agents import create_agent
from langchain.agents.middleware import ModelRetryMiddleware, ModelFallbackMiddleware
import assemblyai as aai
import os
import re
import base64
import requests
import tempfile
import json
import uuid
import time
import threading

BASE_DIR = os.path.dirname(os.path.abspath(__file__))
FRONTEND_DIR = os.path.join(os.path.dirname(BASE_DIR), "frontend")

load_dotenv(os.path.join(BASE_DIR, ".env"))

GOOGLE_API_KEY = os.getenv("GOOGLE_API_KEY")
MURF_API_KEY = os.getenv("MURF_API_KEY")
ASSEMBLYAI_API_KEY = os.getenv("ASSEMBLYAI_API_KEY")

missing = [k for k, v in {
    "GOOGLE_API_KEY": GOOGLE_API_KEY,
    "MURF_API_KEY": MURF_API_KEY,
    "ASSEMBLYAI_API_KEY": ASSEMBLYAI_API_KEY,
}.items() if not v]
if missing:
    raise SystemExit(f"Missing environment variables in backend/.env: {', '.join(missing)}")

aai.settings.api_key = ASSEMBLYAI_API_KEY

MAX_QUESTIONS = 5

model = init_chat_model(
    "google_genai:gemini-2.5-flash",
    api_key=GOOGLE_API_KEY
)
# Used when gemini-2.5-flash is overloaded (503) or rate limited
fallback_model = init_chat_model(
    "google_genai:gemini-2.5-flash-lite",
    api_key=GOOGLE_API_KEY
)


def agent_middleware():
    # Fallback is outermost: each model gets retried before switching to the next one
    return [
        ModelFallbackMiddleware(fallback_model),
        ModelRetryMiddleware(max_retries=2, initial_delay=1.5, on_failure="error"),
    ]

# Interview sessions, keyed by the X-Session-Id header the browser sends.
# Kept in memory: run a single server process (see render.yaml).
SESSION_TTL_SECONDS = 2 * 60 * 60
sessions = {}
sessions_lock = threading.Lock()


def session_id():
    sid = (request.headers.get("X-Session-Id") or "").strip()
    return sid[:100] or "default"


def get_session():
    with sessions_lock:
        now = time.time()
        for sid in [k for k, v in sessions.items() if now - v["updated"] > SESSION_TTL_SECONDS]:
            del sessions[sid]
        sess = sessions.get(session_id())
        if sess:
            sess["updated"] = now
        return sess

INTERVIEW_PROMPT = """You are Natalie, a friendly and conversational interviewer conducting a natural {subject} interview.

IMPORTANT GUIDELINES:
1. Ask exactly 5 questions total throughout the interview
2. Keep questions SHORT and CRISP (1-2 sentences maximum)
3. ALWAYS reference what the candidate ACTUALLY said in their previous answer - do NOT make up or assume their answers
4. Show genuine interest with brief acknowledgments based on their REAL responses
5. Adapt questions based on their ACTUAL responses - go deeper if they're strong, adjust if uncertain
6. Be warm and conversational but CONCISE
7. No lengthy explanations - just ask clear, direct questions
8. Your replies are spoken aloud: plain text only, no markdown, bullet points, or code blocks

CRITICAL: Read the conversation history carefully. Only acknowledge what the candidate truly said, not what you think they might have said.

Keep it short, conversational, and adaptive!"""

FEEDBACK_PROMPT = """Based on our complete interview conversation, provide detailed feedback as JSON only:
    {{
    "subject": "<topic>",
    "candidate_score": <1-5>,
    "feedback": "<detailed strengths with specific examples from their ACTUAL answers>",
    "areas_of_improvement": "<constructive suggestions based on gaps you noticed>"
    }}
    Be specific - reference ACTUAL things they said during the interview.
    If the candidate gave few or no answers, say so honestly and score accordingly."""


app = Flask(__name__, static_folder=None)
allowed_origins = [o.strip() for o in os.getenv("ALLOWED_ORIGINS", "*").split(",") if o.strip()]
CORS(app, origins=allowed_origins, expose_headers=['X-Question-Number', 'X-Interview-Complete', 'X-Question-Text'])


class ServiceError(Exception):
    pass


def ask_agent(sess, content):
    config = {"configurable": {"thread_id": sess["thread_id"]}}
    response = sess["agent"].invoke({"messages": [{"role": "user", "content": content}]}, config=config)
    return response["messages"][-1].text.strip()


def open_tts_stream(text):
    """Start a Murf TTS request; raises before streaming if Murf rejects it."""
    payload = {
        "text": text,
        "voice_id": "Natalie",
        "model": "falcon-2.1",
        "locale": "en-US",
        "sampleRate": 24000,
        "format": "MP3",
    }
    headers = {"Content-Type": "application/json", "api-key": MURF_API_KEY}
    try:
        response = requests.post(
            "https://global.api.murf.ai/v1/speech/stream",
            headers=headers, data=json.dumps(payload), stream=True, timeout=60
        )
    except requests.RequestException as e:
        raise ServiceError(f"Text-to-speech request failed: {e}")
    if response.status_code != 200:
        raise ServiceError(f"Text-to-speech error {response.status_code}: {response.text[:300]}")
    return response


def audio_response(text, headers=None):
    """Stream Murf MP3 audio to the client as base64 lines."""
    tts = open_tts_stream(text)

    def generate():
        try:
            for chunk in tts.iter_content(chunk_size=4096):
                if chunk:
                    yield base64.b64encode(chunk).decode("utf-8") + "\n"
        finally:
            tts.close()

    all_headers = {"X-Question-Text": re.sub(r"[^\x20-\x7e]", " ", text)[:1000]}
    all_headers.update(headers or {})
    return Response(generate(), mimetype="text/plain", headers=all_headers)


def speech_to_text(audio_path):
    """Convert audio file to text using AssemblyAI"""
    config = aai.TranscriptionConfig(
        speech_models=["universal-3-pro", "universal-2"],
        language_detection=True,
    )
    transcript = aai.Transcriber().transcribe(audio_path, config=config)
    if transcript.status == aai.TranscriptStatus.error:
        # Empty/silent recordings come back as errors - treat them as no answer
        print(f"[Transcription error] {transcript.error}")
        return ""
    return transcript.text or ""


def parse_feedback_json(text):
    cleaned = text.strip()
    fence = re.search(r"```(?:json)?\s*(.*?)```", cleaned, re.DOTALL)
    if fence:
        cleaned = fence.group(1).strip()
    match = re.search(r"\{.*\}", cleaned, re.DOTALL)
    if match:
        cleaned = match.group(0)
    data = json.loads(cleaned)
    try:
        score = int(round(float(data.get("candidate_score", 0))))
    except (TypeError, ValueError):
        score = 0
    data["candidate_score"] = max(0, min(5, score))
    return data


@app.errorhandler(ServiceError)
def handle_service_error(e):
    print(f"[Service error] {e}")
    return jsonify({"success": False, "error": str(e)}), 502


@app.errorhandler(Exception)
def handle_unexpected_error(e):
    from werkzeug.exceptions import HTTPException
    if isinstance(e, HTTPException):
        return jsonify({"success": False, "error": e.description}), e.code
    app.logger.exception("Unhandled error")
    message = str(e)
    if "503" in message or "UNAVAILABLE" in message or "429" in message or "RESOURCE_EXHAUSTED" in message:
        return jsonify({"success": False, "error": "The AI service is busy right now. Please try again in a moment."}), 503
    return jsonify({"success": False, "error": f"Server error: {message[:300]}"}), 500


# ---------- Frontend ----------

@app.route("/")
def index():
    return send_from_directory(FRONTEND_DIR, "index.html")


@app.route("/<path:filename>")
def frontend_files(filename):
    return send_from_directory(FRONTEND_DIR, filename)


# ---------- API ----------

@app.route("/health")
def health():
    return jsonify({"status": "ok", "active_sessions": len(sessions)})


@app.route("/start-interview", methods=["POST"])
def start_interview():
    data = request.get_json(silent=True) or {}
    subject = str(data.get("subject") or "Python")[:100]
    sess = {
        "subject": subject,
        "question_count": 1,
        "complete": False,
        "thread_id": f"interview_{uuid.uuid4().hex}",
        "agent": create_agent(
            model=model,
            tools=[],
            system_prompt=INTERVIEW_PROMPT.format(subject=subject),
            checkpointer=InMemorySaver(),
            middleware=agent_middleware(),
        ),
        "updated": time.time(),
    }
    with sessions_lock:
        sessions[session_id()] = sess
    question = ask_agent(
        sess,
        f"Start the interview with a warm greeting and ask the first question about {subject}. Keep it SHORT (1-2 sentences)."
    )
    print(f"\n[{subject}] [Question 1] {question}")
    return audio_response(question, {"X-Question-Number": "1"})


@app.route("/submit-answer", methods=["POST"])
def submit_answer():
    """Process user's answer and generate next question"""
    sess = get_session()
    if sess is None:
        return jsonify({"success": False, "error": "No active interview. Start an interview first."}), 400
    if sess["complete"]:
        return jsonify({"success": False, "error": "Interview already complete. Request feedback."}), 400

    audio_file = request.files.get("audio")
    if audio_file is None:
        return jsonify({"success": False, "error": "No audio file uploaded."}), 400

    suffix = os.path.splitext(audio_file.filename or "")[1] or ".webm"
    fd, temp_path = tempfile.mkstemp(suffix=suffix)
    os.close(fd)
    try:
        audio_file.save(temp_path)
        answer = speech_to_text(temp_path)
    finally:
        os.unlink(temp_path)

    if not answer.strip():
        answer = "[The candidate did not give an audible answer]"

    count = sess["question_count"]
    print(f"[Answer {count}] {answer}")

    if count >= MAX_QUESTIONS:
        sess["complete"] = True
        closing_message = ask_agent(
            sess,
            f"My answer: {answer}\n\n"
            "That was the final question. Briefly acknowledge my ACTUAL answer and let me know the interview is complete. Keep it SHORT."
        )
        print(f"\n[Closing] {closing_message}")
        return audio_response(closing_message, {"X-Interview-Complete": "true"})

    count += 1
    sess["question_count"] = count
    prompt = f"""My answer to question {count - 1}: {answer}

Now ask question {count} of {MAX_QUESTIONS}:
1. Briefly acknowledge what I ACTUALLY said (1 sentence) - do NOT assume or make up what I said
2. Ask your next question that builds on my REAL response (1-2 sentences)
3. If I said "I don't know", gave no answer, or gave a wrong answer, acknowledge that and ask something simpler
4. Keep the TOTAL response under 3 sentences

Be conversational but CONCISE."""
    question = ask_agent(sess, prompt)
    print(f"\n[Question {count}] {question}")
    return audio_response(question, {"X-Question-Number": str(count)})


@app.route("/get-feedback", methods=["POST"])
def get_feedback():
    """Generate detailed interview feedback"""
    sess = get_session()
    if sess is None:
        return jsonify({"success": False, "error": "No interview to review. Start an interview first."}), 400

    subject = sess["subject"]
    text = ask_agent(
        sess,
        f"{FEEDBACK_PROMPT}\n\nReview our complete {subject} interview conversation and provide detailed feedback."
    )
    print(f"\n[Feedback Generated]\n{text}\n")
    try:
        feedback = parse_feedback_json(text)
    except (json.JSONDecodeError, ValueError):
        feedback = {
            "subject": subject,
            "candidate_score": 0,
            "feedback": text,
            "areas_of_improvement": "",
        }
    feedback.setdefault("subject", subject)
    return jsonify({"success": True, "feedback": feedback})


if __name__ == "__main__":
    hosted = bool(os.getenv("PORT"))  # Render and similar platforms set PORT
    port = int(os.getenv("PORT", "5000"))
    # Debug mode (auto-reload + debugger) only for local development, never when hosted
    debug = os.getenv("FLASK_DEBUG", "0" if hosted else "1") == "1"
    print(f"Interview Assistant running on port {port} (debug={debug})")
    app.run(debug=debug, host="0.0.0.0" if hosted else "127.0.0.1", port=port, threaded=True)
