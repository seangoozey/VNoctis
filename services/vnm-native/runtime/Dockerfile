FROM kasmweb/core-ubuntu-jammy:1.16.0

USER root

RUN apt-get update && DEBIAN_FRONTEND=noninteractive apt-get install -y --no-install-recommends \
    libgl1 libglx-mesa0 libgl1-mesa-dri libglu1-mesa mesa-utils \
    libasound2 libpulse0 \
    libsdl2-2.0-0 libsdl2-image-2.0-0 libsdl2-mixer-2.0-0 libopenal1 \
    libfreetype6 fontconfig fonts-dejavu-core fonts-liberation \
    openbox wmctrl xdotool x11-utils x11-xserver-utils \
  && rm -rf /var/lib/apt/lists/*

ENV START_XFCE4=0 \
    START_DE=openbox \
    START_PULSEAUDIO=1 \
    KASM_SVC_AUDIO=1 \
    KASM_SVC_AUDIO_INPUT=0 \
    KASM_SVC_UPLOADS=0 \
    KASM_SVC_WEBCAM=0 \
    KASM_SVC_RECORDER=0 \
    KASM_SVC_PRINTER=0 \
    VNC_RESOLUTION=1280x720 \
    MAX_FRAME_RATE=30 \
    SDL_VIDEO_CENTERED=1 \
    GAME_LAUNCH_SCRIPT="" \
    GAME_SAVE_DIR=/saves/default/game

COPY custom_startup.sh /dockerstartup/custom_startup.sh
COPY run_game.sh /usr/local/bin/vnm-run-game.sh
RUN sed -i 's/\r$//' /dockerstartup/custom_startup.sh /usr/local/bin/vnm-run-game.sh \
  && chmod 755 /dockerstartup/custom_startup.sh /usr/local/bin/vnm-run-game.sh

USER 1000
