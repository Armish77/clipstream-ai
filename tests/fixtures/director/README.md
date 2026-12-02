# Camera Director regression fixtures

Source: NASA Johnson, [T-60 Seconds with Jessica Meir](https://commons.wikimedia.org/wiki/File:T-60_Seconds_with_Jessica_Meir.webm), public domain with separate restrictions on NASA marks. These muted, reduced-resolution derivatives are solely regression inputs. The side-by-side input uses two excerpts of the same astronaut to create two distinct, concurrently visible detection tracks. It does not represent an actual interview or establish real-world framing quality.

With the source at `nasa-source.webm`, regenerate from this directory:

```sh
ffmpeg -ss 12 -i nasa-source.webm -t 12 -an -vf 'fps=12,scale=640:360' -c:v libx264 -crf 27 -pix_fmt yuv420p single.mp4
ffmpeg -ss 12 -i nasa-source.webm -t 12 -an -vf 'fps=12,crop=404:720:220:0,scale=202:360,setsar=1' -c:v libx264 -crf 27 -pix_fmt yuv420p portrait.mp4
ffmpeg -ss 12 -i nasa-source.webm -ss 28 -i nasa-source.webm -t 12 -an -filter_complex '[0:v]fps=12,crop=640:720:130:0,scale=320:360[a];[1:v]fps=12,crop=640:720:130:0,hflip,scale=320:360[b];[a][b]hstack,setsar=1[out]' -map '[out]' -c:v libx264 -crf 27 -pix_fmt yuv420p two-subjects.mp4
```
