FROM node:22-bookworm-slim

ARG LODY_CLI_VERSION=latest
ARG LODY_USER=lody
ARG LODY_UID=1001
ARG LODY_GID=1001

ENV DEBIAN_FRONTEND=noninteractive \
    COREPACK_HOME=/usr/local/share/corepack \
    LODY_PLATFORM=cloud \
    LODY_MACHINE_HOST_TYPE=cloud \
    TONBO_SECRETS_DIR=/run/tonbo/secrets \
    HOME=/home/${LODY_USER} \
    LODY_DATA_DIR=/home/${LODY_USER}/.lody \
    LODY_CLI_DIR=/opt/lody-cli

RUN apt-get update && apt-get install -y --no-install-recommends \
      build-essential \
      ca-certificates \
      curl \
      git \
      gnupg \
      jq \
      openssh-client \
      procps \
      python3 \
      ripgrep \
      sudo \
    && mkdir -p -m 0755 /etc/apt/keyrings \
    && curl -fsSL https://cli.github.com/packages/githubcli-archive-keyring.gpg \
      | tee /etc/apt/keyrings/githubcli-archive-keyring.gpg >/dev/null \
    && chmod go+r /etc/apt/keyrings/githubcli-archive-keyring.gpg \
    && echo "deb [arch=$(dpkg --print-architecture) signed-by=/etc/apt/keyrings/githubcli-archive-keyring.gpg] https://cli.github.com/packages stable main" \
      > /etc/apt/sources.list.d/github-cli.list \
    && apt-get update \
    && apt-get install -y --no-install-recommends gh \
    && rm -rf /var/lib/apt/lists/*

RUN mkdir -p "${COREPACK_HOME}" \
    && corepack enable \
    && corepack prepare pnpm@latest --activate \
    && chmod -R a+rX "${COREPACK_HOME}"

RUN groupadd --gid "${LODY_GID}" "${LODY_USER}" \
    && useradd --uid "${LODY_UID}" --gid "${LODY_GID}" --create-home --shell /bin/bash "${LODY_USER}" \
    && echo "${LODY_USER} ALL=(ALL) NOPASSWD:ALL" > "/etc/sudoers.d/${LODY_USER}" \
    && chmod 0440 "/etc/sudoers.d/${LODY_USER}" \
    && mkdir -p /workspace "${LODY_DATA_DIR}" "${LODY_CLI_DIR}" /etc/tonbo/boot.d \
    && chown -R "${LODY_USER}:${LODY_USER}" /workspace "/home/${LODY_USER}" "${COREPACK_HOME}" \
    && chmod 0700 "${LODY_DATA_DIR}" \
    && su -s /bin/bash "${LODY_USER}" -c "pnpm --version"

COPY --chmod=0755 scripts/lody-cloud-prune-cli /usr/local/bin/lody-cloud-prune-cli

# Install with --prefix (instead of `npm install -g`) so npm's Arborist properly
# filters optionalDependencies by os/cpu/libc even when a package sets bundleDependencies.
# Override HOME=/root so root-run npm never leaves root-owned files in /home/${LODY_USER}/.npm.
RUN HOME=/root npm install \
      --prefix "${LODY_CLI_DIR}" \
      --no-audit \
      --no-fund \
      --no-package-lock \
      --omit=dev \
      --os=linux \
      --cpu=arm64 \
      --libc=glibc \
      "lody@${LODY_CLI_VERSION}" \
    && ln -sf "${LODY_CLI_DIR}/node_modules/.bin/lody" /usr/local/bin/lody \
    && /usr/local/bin/lody-cloud-prune-cli "${LODY_CLI_DIR}" \
    && HOME=/root npm cache clean --force \
    && rm -rf /root/.npm "/home/${LODY_USER}/.npm" /tmp/*

COPY --chmod=0755 scripts/lody-cloud-entrypoint /usr/local/bin/lody-cloud-entrypoint
COPY --chmod=0755 scripts/lody-cloud-ensure-running /usr/local/bin/lody-cloud-ensure-running
COPY --chmod=0755 scripts/10-lody-daemon /etc/tonbo/boot.d/10-lody-daemon
COPY --chmod=0755 scripts/lody-cloud-on-resume /etc/tonbo/on-resume

USER ${LODY_USER}
WORKDIR /workspace

ENTRYPOINT ["/usr/local/bin/lody-cloud-entrypoint"]
