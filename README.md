# AI Interview Assistant

Voice mock-interview app. Natalie (Gemini) asks 5 adaptive questions out loud (Murf TTS), you answer by voice (AssemblyAI transcription), and you get a scored feedback report.

- `backend/` – Flask API (deploy to **Render**)
- `frontend/` – static HTML/JS (deploy to **Vercel**)

## Run locally

```bash
pip install -r backend/requirements.txt
# create backend/.env with GOOGLE_API_KEY, MURF_API_KEY, ASSEMBLYAI_API_KEY
python backend/app.py
```

Open http://127.0.0.1:5000 (Flask also serves the frontend locally).

## Deploy

### 1. Backend → Render

1. On https://dashboard.render.com choose **New → Blueprint** and pick this repository. Render reads `render.yaml`.
2. When asked, fill in `GOOGLE_API_KEY`, `MURF_API_KEY` and `ASSEMBLYAI_API_KEY`.
3. After the deploy, open `https://<your-service>.onrender.com/health`. It should return `{"status": "ok", ...}`.

Manual alternative (**New → Web Service**): root directory `backend`, build `pip install -r requirements.txt`, start `gunicorn app:app --workers 1 --threads 8 --timeout 180 --bind 0.0.0.0:$PORT`, plus the three API keys and `PYTHON_VERSION=3.12.7` as environment variables.

Keep **1 worker**: interview sessions are held in memory.

### 2. Frontend → Vercel

1. Put your Render URL in `frontend/config.js` (`window.API_BASE_URL`) and push.
2. On https://vercel.com choose **Add New → Project**, import this repository, and set **Root Directory** to `frontend`. Framework preset: **Other**, no build command.
3. Deploy, then open the Vercel URL and allow microphone access.

### 3. Optional: lock down CORS

In Render, set `ALLOWED_ORIGINS` to your Vercel URL (for example `https://your-app.vercel.app`; separate several with commas).

### Notes

- Render's free plan sleeps after ~15 minutes idle; the first request then takes ~30–60 s. The page pings `/health` on load to start waking it.
- Sessions are lost whenever the Render service restarts or redeploys.
