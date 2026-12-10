ARG NODE_IMAGE=node:24-bookworm
FROM ${NODE_IMAGE}
ARG SDK_UID=1000
ARG SDK_GID=1000
RUN apt-get update && apt-get install -y --no-install-recommends python3 \
    && rm -rf /var/lib/apt/lists/* \
    && groupadd --non-unique --gid ${SDK_GID} demo \
    && useradd --non-unique --uid ${SDK_UID} --gid ${SDK_GID} --create-home --home-dir /demo demo
ENV HOME=/demo XDG_CONFIG_HOME=/demo/.config SHELL=/bin/bash \
    npm_config_cache=/demo/.npm npm_config_update_notifier=false \
    FESTIVAL_HOME=/demo/.obey/installer \
    PATH=/demo/.obey/installer/bin:/demo/.local/bin:/usr/local/sbin:/usr/local/bin:/usr/sbin:/usr/bin:/sbin:/bin
USER demo
WORKDIR /sdk
