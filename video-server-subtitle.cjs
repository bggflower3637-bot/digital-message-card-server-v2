const express = require("express");
const cors = require("cors");
const dotenv = require("dotenv");
const OpenAI = require("openai");
const multer = require("multer");
const fs = require("fs");
const path = require("path");
const { spawn } = require("child_process");

dotenv.config();

const app = express();
const port = 3000;
const FFMPEG_PATH = "C:\\ffmpeg\\bin\\ffmpeg.exe";

const openai = new OpenAI({
  apiKey: process.env.OPENAI_API_KEY,
});

const uploadsDir = path.join(__dirname, "uploads");
const outputsDir = path.join(__dirname, "outputs");
const assetsMusicDir = path.join(__dirname, "assets", "music");
const assetsBgDir = path.join(__dirname, "assets", "backgrounds");

for (const dir of [uploadsDir, outputsDir, assetsMusicDir, assetsBgDir]) {
  if (!fs.existsSync(dir)) fs.mkdirSync(dir, { recursive: true });
}

const upload = multer({ dest: uploadsDir });

app.use(cors());
app.use(express.json());
app.use(express.urlencoded({ extended: true }));
app.use("/outputs", express.static(outputsDir));
app.use("/uploads", express.static(uploadsDir));

app.get("/", function (_req, res) {
  res.send(`
    <!doctype html>
    <html lang="ko">
    <head>
      <meta charset="utf-8" />
      <title>Digital Message Card Test</title>
      <style>
        body { font-family: Arial, sans-serif; max-width: 760px; margin: 40px auto; padding: 0 16px; }
        textarea, input, button { width: 100%; padding: 12px; margin-top: 10px; box-sizing: border-box; }
        button { cursor: pointer; }
        .card { border: 1px solid #ddd; border-radius: 12px; padding: 16px; margin-top: 20px; }
        video { width: 100%; margin-top: 12px; border-radius: 12px; background: #000; }
        pre { white-space: pre-wrap; }
      </style>
    </head>
    <body>
      <h1>디지털 메시지 카드 테스트</h1>

      <form id="form">
        <label>상황 설명</label>
        <textarea name="situation" rows="5" required></textarea>

        <label>이메일</label>
        <input type="email" name="email" required />

        <label>사진 (선택)</label>
        <input type="file" name="photo" accept="image/*" />

        <button type="submit">Create Video</button>
      </form>

      <div class="card">
        <strong>상태</strong>
        <pre id="status">대기 중...</pre>
      </div>

      <div class="card">
        <strong>생성 메시지</strong>
        <pre id="message">아직 없음</pre>
      </div>

      <div class="card">
        <strong>결과 영상</strong>
        <video id="video" controls></video>
      </div>

      <script>
        const form = document.getElementById("form");
        const statusEl = document.getElementById("status");
        const messageEl = document.getElementById("message");
        const videoEl = document.getElementById("video");

        form.addEventListener("submit", async function (e) {
          e.preventDefault();
          statusEl.textContent = "생성 중...";
          messageEl.textContent = "생성 중...";
          videoEl.removeAttribute("src");
          videoEl.load();

          try {
            const formData = new FormData(form);

            const res = await fetch("/create-video", {
              method: "POST",
              body: formData
            });

            const data = await res.json();

            if (!res.ok || !data.ok) {
              throw new Error(data.error || "영상 생성 실패");
            }

            statusEl.textContent = "완료";
            messageEl.textContent = data.script || "(메시지 없음)";

            if (data.video_url) {
              videoEl.src = data.video_url;
              videoEl.load();
            }
          } catch (err) {
            statusEl.textContent = "에러: " + err.message;
            messageEl.textContent = "실패";
          }
        });
      </script>
    </body>
    </html>
  `);
});

function runFfmpeg(args) {
  return new Promise(function (resolve, reject) {
    console.log("FFmpeg args:", args.join(" "));
    const ff = spawn(FFMPEG_PATH, args, { windowsHide: true });

    let stderr = "";

    ff.stderr.on("data", function (data) {
      const text = data.toString();
      stderr += text;
      process.stdout.write(text);
    });

    ff.on("error", function (err) {
      reject(new Error("FFmpeg 실행 실패: " + err.message));
    });

    ff.on("close", function (code) {
      if (code === 0) {
        resolve();
      } else {
        reject(new Error("FFmpeg 종료 코드 " + code + "\n" + stderr));
      }
    });
  });
}

async function generateMessage(situation) {
  const completion = await openai.chat.completions.create({
    model: "gpt-4o-mini",
    temperature: 0.8,
    messages: [
      {
        role: "system",
        content: "You write short, warm, natural spoken messages for a digital message card. Keep it concise, emotionally natural, and easy to speak aloud. Write in Korean."
      },
      {
        role: "user",
        content: "상황: " + situation + "\n자연스럽고 짧은 spoken 메시지로 한국어로 써줘."
      }
    ]
  });

  const text =
    completion.choices &&
    completion.choices[0] &&
    completion.choices[0].message &&
    completion.choices[0].message.content
      ? completion.choices[0].message.content.trim()
      : "";

  if (!text) throw new Error("메시지 생성 실패");
  return text;
}

async function generateTtsMp3(message, outputPath) {
  const speech = await openai.audio.speech.create({
    model: "gpt-4o-mini-tts",
    voice: "alloy",
    input: message,
    format: "mp3"
  });

  const buffer = Buffer.from(await speech.arrayBuffer());
  fs.writeFileSync(outputPath, buffer);
}

function createSrt(text, outputPath, seconds) {
  const safeText = String(text).replace(/\r/g, "").trim();
  const endSeconds = String(seconds).padStart(2, "0");
  const srt =
`1
00:00:00,000 --> 00:00:${endSeconds},000
${safeText}
`;
  fs.writeFileSync(outputPath, srt, "utf8");
}

app.post("/create-video", upload.single("photo"), async function (req, res) {
  try {
    const situation = (req.body.situation || "").trim();
    const email = (req.body.email || "").trim();

    console.log("상황:", situation);
    console.log("이메일:", email || "(없음)");

    if (!situation) {
      return res.status(400).json({ ok: false, error: "상황 설명이 필요합니다." });
    }

    const bgVideoPath = path.join(assetsBgDir, "default.mp4");
    const bgMusicPath = path.join(assetsMusicDir, "default.mp3");

    if (!fs.existsSync(bgVideoPath)) {
      return res.status(400).json({ ok: false, error: "assets/backgrounds/default.mp4 파일이 없습니다." });
    }

    if (!fs.existsSync(bgMusicPath)) {
      return res.status(400).json({ ok: false, error: "assets/music/default.mp3 파일이 없습니다." });
    }

    const timestamp = Date.now();
    const ttsPath = path.join(uploadsDir, "tts_" + timestamp + ".mp3");
    const subtitlePath = path.join(outputsDir, "sub_" + timestamp + ".srt");
    const step1Path = path.join(outputsDir, "step1_" + timestamp + ".mp4");
    const finalFile = "final_" + timestamp + ".mp4";
    const finalPath = path.join(outputsDir, finalFile);

    const message = await generateMessage(situation);
    console.log("생성 메시지:", message);

    await generateTtsMp3(message, ttsPath);
    console.log("TTS 생성 완료:", ttsPath);

    createSrt(message, subtitlePath, 8);
    console.log("자막 생성 완료:", subtitlePath);

    await runFfmpeg([
      "-y",
      "-stream_loop", "-1",
      "-i", bgVideoPath,
      "-i", ttsPath,
      "-map", "0:v:0",
      "-map", "1:a:0",
      "-c:v", "libx264",
      "-pix_fmt", "yuv420p",
      "-c:a", "aac",
      "-shortest",
      step1Path
    ]);

    const subtitleRelative = "outputs/" + path.basename(subtitlePath);

    await runFfmpeg([
      "-y",
      "-i", step1Path,
      "-stream_loop", "-1",
      "-i", bgMusicPath,
      "-filter_complex", "[0:a]volume=1.0[speech];[1:a]volume=0.18[music];[speech][music]amix=inputs=2:duration=first:dropout_transition=2[aout]",
      "-vf", "subtitles=" + subtitleRelative,
      "-map", "0:v:0",
      "-map", "[aout]",
      "-c:v", "libx264",
      "-pix_fmt", "yuv420p",
      "-c:a", "aac",
      "-shortest",
      finalPath
    ]);

    console.log("영상 생성 완료:", finalPath);

    return res.json({
      ok: true,
      script: message,
      video_url: "/outputs/" + finalFile
    });
  } catch (error) {
    console.error("create-video 에러:", error);
    return res.status(500).json({
      ok: false,
      error: error && error.message ? error.message : "서버 오류"
    });
  }
});

app.listen(port, function () {
  console.log("Server running on port " + port);
});
