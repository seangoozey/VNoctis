FROM python:3.12-slim

ENV DEBIAN_FRONTEND=noninteractive \
    PIP_NO_CACHE_DIR=1 \
    SDL_AUDIODRIVER=pulseaudio \
    SDL_VIDEO_CENTERED=1 \
    PYTHONUNBUFFERED=1

RUN apt-get update && apt-get install -y --no-install-recommends \
    xvfb xauth x11-utils x11-xserver-utils xdotool wmctrl openbox libxtst6 libx11-6 \
    pulseaudio ffmpeg \
    libgl1 libglx-mesa0 libgl1-mesa-dri libglu1-mesa mesa-utils \
    libasound2 libpulse0 \
    libsdl2-2.0-0 libsdl2-image-2.0-0 libsdl2-mixer-2.0-0 libopenal1 \
    libfreetype6 fontconfig fonts-dejavu-core fonts-liberation \
    procps tini \
  && rm -rf /var/lib/apt/lists/*

RUN pip install --no-cache-dir aiortc==1.18.0 numpy==2.2.1 aiohttp==3.11.11

RUN useradd -m -u 1000 gameuser \
  && mkdir -p /tmp/.X11-unix /saves \
  && chmod 1777 /tmp/.X11-unix

COPY entry.py /opt/vnm-webrtc/entry.py
# Ensure non-root gameuser (UID 1000) can read entry.py regardless of host umask/git modes.
RUN chmod 755 /opt/vnm-webrtc /opt/vnm-webrtc/entry.py

ENV HOME=/home/gameuser
USER gameuser

EXPOSE 8080

ENTRYPOINT ["/usr/bin/tini", "--", "python3", "/opt/vnm-webrtc/entry.py"]
