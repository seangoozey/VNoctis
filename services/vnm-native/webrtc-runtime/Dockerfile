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
    libegl1 libegl-mesa0 libglvnd0 libxv1 \
    libasound2 libpulse0 \
    libsdl2-2.0-0 libsdl2-image-2.0-0 libsdl2-mixer-2.0-0 libopenal1 \
    libfreetype6 fontconfig fonts-dejavu-core fonts-liberation \
    procps tini curl ca-certificates \
  && rm -rf /var/lib/apt/lists/*

# VirtualGL for headless GPU OpenGL (EGL back end renders on the NVIDIA GPU and
# composites uncompressed 'proxy' frames into Xvfb). Pinned version + SHA256.
ARG VIRTUALGL_VERSION=3.1.5
ARG VIRTUALGL_DEB_SHA256=df3f7788ce41b182a47c0d298e5cd6d2d63579522cb41825970b7726e825485e
RUN curl -fsSL "https://github.com/VirtualGL/virtualgl/releases/download/${VIRTUALGL_VERSION}/virtualgl_${VIRTUALGL_VERSION}_amd64.deb" -o /tmp/virtualgl.deb \
  && echo "${VIRTUALGL_DEB_SHA256}  /tmp/virtualgl.deb" | sha256sum -c - \
  && { dpkg -i /tmp/virtualgl.deb || { apt-get update && apt-get -f install -y --no-install-recommends; }; } \
  && rm -f /tmp/virtualgl.deb \
  && rm -rf /var/lib/apt/lists/* \
  && test -x /opt/VirtualGL/bin/vglrun

RUN pip install --no-cache-dir aiortc==1.18.0 numpy==2.2.1 aiohttp==3.14.5

RUN useradd -m -u 1000 gameuser \
  && mkdir -p /tmp/.X11-unix /saves \
  && chmod 1777 /tmp/.X11-unix

COPY entry.py /opt/vnm-webrtc/entry.py
COPY overlay.py /opt/vnm-webrtc/overlay.py
# Ensure non-root gameuser (UID 1000) can read entry.py regardless of host umask/git modes.
RUN chmod 755 /opt/vnm-webrtc /opt/vnm-webrtc/entry.py /opt/vnm-webrtc/overlay.py

ENV HOME=/home/gameuser
USER gameuser

EXPOSE 8080

# -s (subreaper) keeps tini happy when Docker also injects its own PID 1 init
# (`init: true` in supervisor session containers) and still reaps directly when
# the runtime image is launched without an external init.
ENTRYPOINT ["/usr/bin/tini", "-s", "--", "python3", "/opt/vnm-webrtc/entry.py"]
