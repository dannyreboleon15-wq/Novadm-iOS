import glob
import os
import re
import sys
from urllib.parse import unquote


def extract_url(raw):
    text = (raw or "").strip()
    if "%3A%2F%2F" in text or "%3a%2f%2f" in text:
        text = unquote(text)
    m = re.search(r"https?://[^\s<>\"']+", text)
    if not m:
        return ""
    return m.group(0).rstrip("),.;")


def main():
    if len(sys.argv) < 2:
        print("ERROR: Falta el enlace.")
        sys.exit(1)

    url = extract_url(sys.argv[1])
    quality = (sys.argv[2] if len(sys.argv) > 2 else "720").strip().lower()

    if not url:
        print("ERROR: Enlace no valido.")
        sys.exit(1)

    try:
        import yt_dlp
    except ImportError:
        print("ERROR: Falta yt-dlp. Ejecuta en a-Shell mini: pip install -U yt-dlp")
        sys.exit(1)

    docs_dir = os.path.expanduser("~/Documents")
    if os.path.isdir(docs_dir):
        os.chdir(docs_dir)

    # Limpiar archivo temporal anterior para no duplicar videos viejos
    for old in glob.glob("novadm_out.*"):
        try:
            os.remove(old)
        except OSError:
            pass

    if quality == "mp3":
        opts = {
            "noplaylist": True,
            "concurrent_fragment_downloads": 8,
            "format": "bestaudio/best",
            "outtmpl": "novadm_out.%(ext)s",
            "postprocessors": [
                {
                    "key": "FFmpegExtractAudio",
                    "preferredcodec": "mp3",
                    "preferredquality": "192",
                }
            ],
            "quiet": False,
            "no_warnings": True,
        }
        target_name = "novadm_out.mp3"
    else:
        max_h = 1080 if quality == "1080" else (480 if quality == "480" else 720)
        fmt = (
            f"bestvideo[height<={max_h}][vcodec^=avc1][ext=mp4]+bestaudio[acodec^=mp4a]/"
            f"bestvideo[height<={max_h}][ext=mp4]+bestaudio[ext=m4a]/"
            f"best[height<={max_h}][ext=mp4]/best[ext=mp4]/best"
        )
        opts = {
            "noplaylist": True,
            "concurrent_fragment_downloads": 8,
            "format": fmt,
            "merge_output_format": "mp4",
            "outtmpl": "novadm_out.%(ext)s",
            "quiet": False,
            "no_warnings": True,
        }
        target_name = "novadm_out.mp4"

    with yt_dlp.YoutubeDL(opts) as ydl:
        ydl.download([url])

    # Asegurar nombre fijo para que Atajos lo encuentre siempre
    if not os.path.exists(target_name):
        candidates = [
            f for f in glob.glob("novadm_out.*")
            if not f.endswith(".part") and not f.endswith(".ytdl")
        ]
        if candidates:
            os.replace(candidates[0], target_name)

    if os.path.exists(target_name):
        print(f"OK: {target_name}")
    else:
        print("ERROR: No se genero el archivo de salida.")
        sys.exit(1)


if __name__ == "__main__":
    main()
