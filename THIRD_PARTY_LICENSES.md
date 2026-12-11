# Third-Party Open-Source Software & License Notices

This project integrates with and references free, open-source tools strictly through their documented command-line and HTTP interfaces. No GPL/AGPL source code was copied into this repository.

## Integrated Runtime Tools

1. **yt-dlp** — <https://github.com/yt-dlp/yt-dlp>
   - **License:** The Unlicense (Public Domain dedication)
   - **Usage:** Executed as an external subprocess inside the Python FastAPI microservice (`python_server.py`) for video/audio metadata extraction and downloading across supported public websites.

2. **gallery-dl** — <https://github.com/mikf/gallery-dl>
   - **License:** GNU General Public License v2.0 (GPL-2.0)
   - **Usage:** Executed as an external subprocess inside the Python FastAPI microservice (`python_server.py`) for supported image galleries, photo albums, and collections. Users distributing container images containing `gallery-dl` must honor GPL-2.0 requirements for `gallery-dl` itself.

3. **FFmpeg** — <https://ffmpeg.org/>
   - **License:** GNU Lesser General Public License v2.1+ (LGPL-2.1+) / GNU General Public License v2.0+ (GPL-2.0+) depending on system build configuration
   - **Usage:** Invoked by `yt-dlp` via system CLI for audio extraction (MP3), stream muxing, and container merging.

## Architectural & UX References (Independent Implementation)

4. **MeTube** — <https://github.com/alexta69/metube>
   - **License:** MIT License
   - **Reference:** Studied for web download queue UX, background job progress tracking, and yt-dlp workflow design.

5. **Cobalt** — <https://github.com/imputnet/cobalt>
   - **License:** GNU Affero General Public License v3.0 (AGPL-3.0)
   - **Reference:** Studied for clean universal URL input UX and API architecture only. Zero Cobalt source code is reused in this project.

## Responsible Use Notice

This software is intended solely for downloading publicly accessible media or content you are legally authorized to access and save. It does not bypass DRM, paywalls, or private authentication protections.
