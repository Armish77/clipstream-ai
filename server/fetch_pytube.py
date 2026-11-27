#!/usr/bin/env python3
"""Fallback YouTube fetcher using pytubefix.

yt-dlp and pytubefix talk to YouTube with different request patterns; when a
proxy or YouTube refuses one pattern, the other may still pass. Used only as a
best-effort fallback leg by server/index.js.

Usage: fetch_pytube.py <url> <output_path> [proxy_url]
Prints exactly one JSON object on stdout:
  {"ok": true, "title": ..., "duration": ..., "client": ...}
  {"ok": false, "error": ...}
"""
import json
import os
import sys


def main():
    url = sys.argv[1]
    out_path = sys.argv[2]
    proxy = sys.argv[3] if len(sys.argv) > 3 else ""
    proxies = {"http": proxy, "https": proxy} if proxy else None
    try:
        from pytubefix import YouTube
    except Exception as e:
        print(json.dumps({"ok": False, "error": f"pytubefix unavailable: {e}"}))
        return
    last_err = None
    for client in ("WEB", "ANDROID", "IOS", "WEB_EMBED"):
        try:
            yt = YouTube(url, client=client, proxies=proxies)
            stream = (
                yt.streams.filter(progressive=True, file_extension="mp4")
                .order_by("resolution")
                .desc()
                .first()
            )
            if stream is None:
                stream = yt.streams.get_highest_resolution(progressive=True)
            if stream is None:
                raise RuntimeError("no progressive mp4 stream")
            stream.download(
                output_path=os.path.dirname(out_path),
                filename=os.path.basename(out_path),
            )
            if not os.path.exists(out_path) or os.path.getsize(out_path) < 50000:
                raise RuntimeError("downloaded file missing or too small")
            print(json.dumps({
                "ok": True,
                "title": yt.title or "",
                "duration": int(yt.length or 0),
                "client": client,
            }))
            return
        except Exception as e:
            last_err = e
    print(json.dumps({"ok": False, "error": str(last_err)[:600]}))


if __name__ == "__main__":
    main()
