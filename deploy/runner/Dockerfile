# syntax=docker/dockerfile:1.7
# The runner's VM image: the Linux the runner boots for each workroom on its own machine, one VM per workroom, with no
# network device. Its supervisor is workroom/supervisor.ts in VM mode and its browser service workroom/browser/,
# bundled; around them are Node 24, Bun, Foundry, Playwright's headless Chromium, git and Python 3.
#
# Build it with
#
#   deploy/runner/build.sh OUT
#
# which pins BuildKit, sets every time in the image to the commit's, loads the guest's files into Docker as
# shipped-agents-runner for the tests, and writes what the runner boots into OUT: rootfs.img (ext4), vmlinux (the
# kernel, uncompressed, as Apple's Linux boot loader takes it), initrd.img, image.json and SHA256SUMS. The image's id
# is the SHA-256 of SHA256SUMS.
#
# The base is pinned by digest, Debian's packages by a snapshot of its archive, and every download by its SHA-256.
ARG NODE_IMAGE=node:24.23.0-bookworm-slim@sha256:f3690d9da7fcdea20facb2f14f08cbd0f6e442164d8b4bae44f11e850597b48f

FROM ${NODE_IMAGE} AS debian
# Debian's archive as it stood at this time, as for the workroom image. Backports is there for the disk stage's
# e2fsprogs alone: apt takes nothing from it unless asked.
ARG DEBIAN_SNAPSHOT=20261205T000000Z
RUN rm -f /etc/apt/sources.list.d/debian.sources \
 && for suite in bookworm bookworm-updates bookworm-backports; do echo "deb [check-valid-until=no] http://snapshot.debian.org/archive/debian/${DEBIAN_SNAPSHOT} ${suite} main"; done > /etc/apt/sources.list \
 && echo "deb [check-valid-until=no] http://snapshot.debian.org/archive/debian-security/${DEBIAN_SNAPSHOT} bookworm-security main" >> /etc/apt/sources.list \
 && printf '#!/bin/sh\nfor try in 1 2 3; do apt-get update -o Acquire::Retries=3 && apt-get install -y --no-install-recommends -o Acquire::Retries=3 "$@" && exit 0; sleep 30; done\nexit 1\n' > /usr/local/sbin/apt-install \
 && chmod 0755 /usr/local/sbin/apt-install

# The browser service bundled into one file, with zod and viem in it and playwright-core beside it, all at the versions
# package-lock.json pins.
FROM debian AS bundle
WORKDIR /src
COPY package.json package-lock.json ./
RUN npm ci --ignore-scripts --no-audit --no-fund
COPY src/runner/ src/runner/
COPY workroom/ workroom/
RUN node_modules/.bin/esbuild workroom/browser/main.ts --bundle --platform=node --format=esm --target=node24 --external:playwright-core \
      --banner:js="import { createRequire } from 'node:module'; const require = createRequire(import.meta.url);" \
      --legal-comments=none --log-level=warning --outfile=/out/browser.mjs \
 && mkdir /out/node_modules \
 && cp -a node_modules/playwright-core /out/node_modules/playwright-core \
 && cp workroom/supervisor.ts workroom/scrub.ts /out/

# Playwright's headless shell of Chromium, and the ffmpeg it records each session's video with: the zips playwright-core
# downloads on linux/arm64 at the version package-lock.json pins, fetched from the same addresses and checked by their
# SHA-256, then unpacked and marked installed where playwright-core looks for them. The build stops if playwright-core
# names other builds, so a new playwright-core comes with new pins.
FROM debian AS chromium
ARG CHROMIUM_VERSION=159.0.8154.6
ARG CHROMIUM_REVISION=1255
ARG CHROMIUM_SHA256=e1262e9f4f244c441dcb54aa0e9abe4cf7b266ab02dc666fd975bd55aba9b3dc
ARG FFMPEG_REVISION=1013
ARG FFMPEG_SHA256=457360e803a7d8d5f8f7f5ecf562b2d338f6b4f7f86339d0c31938a451e8878b
COPY --from=bundle /out/node_modules/playwright-core/browsers.json /tmp/browsers.json
RUN node -e 'const [file, revision, version, ffmpeg] = process.argv.slice(1); \
      const named = Object.fromEntries(require(file).browsers.map((b) => [b.name, b])); \
      const shell = named["chromium-headless-shell"]; \
      if (shell.revision === revision && shell.browserVersion === version && named.ffmpeg.revision === ffmpeg) process.exit(0); \
      console.error(`playwright-core wants Chromium ${shell.browserVersion} (${shell.revision}) and ffmpeg ${named.ffmpeg.revision}: set the CHROMIUM_ and FFMPEG_ arguments to them, with the SHA-256 of each zip.`); \
      process.exit(1);' /tmp/browsers.json "${CHROMIUM_REVISION}" "${CHROMIUM_VERSION}" "${FFMPEG_REVISION}" \
 && apt-install curl ca-certificates unzip \
 && curl -fsSL --retry 5 --retry-all-errors --retry-delay 10 -o /tmp/shell.zip "https://cdn.playwright.dev/builds/cft/${CHROMIUM_VERSION}/linux-arm64/chrome-headless-shell-linux-arm64.zip" \
 && echo "${CHROMIUM_SHA256}  /tmp/shell.zip" | sha256sum -c - \
 && curl -fsSL --retry 5 --retry-all-errors --retry-delay 10 -o /tmp/ffmpeg.zip "https://cdn.playwright.dev/dbazure/download/playwright/builds/ffmpeg/${FFMPEG_REVISION}/ffmpeg-linux-arm64.zip" \
 && echo "${FFMPEG_SHA256}  /tmp/ffmpeg.zip" | sha256sum -c - \
 && mkdir -p /opt/ms-playwright \
 && unzip -q /tmp/shell.zip -d "/opt/ms-playwright/chromium_headless_shell-${CHROMIUM_REVISION}" \
 && unzip -q /tmp/ffmpeg.zip -d "/opt/ms-playwright/ffmpeg-${FFMPEG_REVISION}" \
 && touch "/opt/ms-playwright/chromium_headless_shell-${CHROMIUM_REVISION}/INSTALLATION_COMPLETE" "/opt/ms-playwright/ffmpeg-${FFMPEG_REVISION}/INSTALLATION_COMPLETE" \
 && chmod -R a+rX,go-w /opt/ms-playwright

FROM debian AS guest
ARG SOURCE_DATE_EPOCH
ARG BUN_RELEASE=bun-v1.4.5
ARG BUN_SHA256=18656a3bf0ea5641f5796ae4213b75255579a70a0fded2f337933785568cdf84
ARG FOUNDRY_RELEASE=v1.8.1
ARG FOUNDRY_SHA256=27a32bd282d73018ab4d043de15ab0320b561c71b4bf3a549b130a0806e79f5c
ARG SOLC_VERSION=0.8.36
ARG SOLC_BUILD=solc-linux-arm64-v0.8.36+commit.8a079791
ARG SOLC_SHA256=3907c0ad4e33650ced040473d7bd7d9837a7675bd40628236f9d97f9ab3657c5
ENV DEBIAN_FRONTEND=noninteractive

# Debian's cloud kernel boots the VM directly, its initrd carrying the virtio drivers for the disks and the console:
# under Apple's framework hvc0 is the guest's one console, and its driver is a module, so the initrd loads it before
# anything else and the boot's messages reach the runner's console log. Then systemd, socat for vsock, e2fsprogs for
# the work disk, the job's tools, fonts, and the libraries Playwright lists for Chromium on Debian 12.
# initramfs-tools honours SOURCE_DATE_EPOCH, so the initrd comes out the same each build.
RUN apt-install systemd systemd-sysv udev kmod initramfs-tools linux-image-cloud-arm64 \
      socat e2fsprogs procps python3 git curl ca-certificates jq xz-utils bzip2 \
      fontconfig fonts-liberation fonts-noto-core fonts-noto-color-emoji \
      libasound2 libatk-bridge2.0-0 libatk1.0-0 libatspi2.0-0 libcairo2 libcups2 libdbus-1-3 libdrm2 libgbm1 libglib2.0-0 \
      libnspr4 libnss3 libpango-1.0-0 libx11-6 libxcb1 libxcomposite1 libxdamage1 libxext6 libxfixes3 libxkbcommon0 \
      libxrandr2 libfontconfig1 libfreetype6 \
 && apt-get clean \
 && printf '%s\n' virtio_pci virtio_console >> /etc/initramfs-tools/modules \
 && update-initramfs -u -k all

# Bun, Foundry's forge, cast and anvil, and the solc the Foundry check builds with, each checked by its SHA-256. solc
# sits where svm keeps compilers; the boot copies it into the job's HOME, so forge finds it without a network.
RUN curl -fsSL --retry 5 --retry-all-errors --retry-delay 10 -o /tmp/bun.zip "https://github.com/oven-sh/bun/releases/download/${BUN_RELEASE}/bun-linux-aarch64.zip" \
 && echo "${BUN_SHA256}  /tmp/bun.zip" | sha256sum -c - \
 && python3 -c 'import sys, zipfile; zipfile.ZipFile(sys.argv[1]).extract("bun-linux-aarch64/bun", "/tmp")' /tmp/bun.zip \
 && install -m 0755 /tmp/bun-linux-aarch64/bun /usr/local/bin/bun \
 && ln -s bun /usr/local/bin/bunx \
 && curl -fsSL --retry 5 --retry-all-errors --retry-delay 10 -o /tmp/foundry.tar.gz "https://github.com/foundry-rs/foundry/releases/download/${FOUNDRY_RELEASE}/foundry_${FOUNDRY_RELEASE}_linux_arm64.tar.gz" \
 && echo "${FOUNDRY_SHA256}  /tmp/foundry.tar.gz" | sha256sum -c - \
 && tar -xzf /tmp/foundry.tar.gz -C /usr/local/bin forge cast anvil \
 && mkdir -p "/opt/svm/${SOLC_VERSION}" \
 && curl -fsSL --retry 5 --retry-all-errors --retry-delay 10 -o "/opt/svm/${SOLC_VERSION}/solc-${SOLC_VERSION}" "https://binaries.soliditylang.org/linux-arm64/${SOLC_BUILD}" \
 && echo "${SOLC_SHA256}  /opt/svm/${SOLC_VERSION}/solc-${SOLC_VERSION}" | sha256sum -c - \
 && chmod 0755 "/opt/svm/${SOLC_VERSION}/solc-${SOLC_VERSION}" \
 && rm -rf /tmp/bun* /tmp/foundry.tar.gz \
 && bun --version && forge --version && "/opt/svm/${SOLC_VERSION}/solc-${SOLC_VERSION}" --version

# The supervisor, the browser service, and the Chromium and ffmpeg that playwright-core expects.
COPY --from=bundle /out/ /opt/guest/
COPY --from=chromium /opt/ms-playwright/ /opt/ms-playwright/

COPY deploy/runner/sa-guest /opt/guest/sa-guest
COPY deploy/runner/sa-guest.service /etc/systemd/system/sa-guest.service

# The workroom's uids, written out rather than added so no file holds the day of the build: the job, its background
# commands in its group, the acceptance unpack, the browser and the egress forwarder. Nobody logs in: no password, no
# shell, no getty, no ssh. systemd boots to sa-guest and nothing else of note. No file keeps a setuid or setgid bit,
# and the caches and logs the installs left, each holding the time of the build, go. No process may make a user
# namespace, which would hand the job's commands a root of their own and the kernel code only root reaches; Debian's
# kernel has a switch for unprivileged ones, and a limit of none covers every uid.
RUN printf '%s\n' 'sa-job:x:20000:' 'sa-unpack:x:20100:' 'sa-browser:x:20200:' 'sa-egress:x:20300:' >> /etc/group \
 && printf '%s\n' 'sa-job:!::' 'sa-unpack:!::' 'sa-browser:!::' 'sa-egress:!::' >> /etc/gshadow \
 && printf '%s\n' \
      'sa-job:x:20000:20000:workroom job:/work:/usr/sbin/nologin' \
      'sa-background:x:20001:20000:workroom background commands:/work:/usr/sbin/nologin' \
      'sa-unpack:x:20100:20100:workroom unpack:/nonexistent:/usr/sbin/nologin' \
      'sa-browser:x:20200:20200:workroom browser:/var/lib/sa-browser:/usr/sbin/nologin' \
      'sa-egress:x:20300:20300:workroom egress:/nonexistent:/usr/sbin/nologin' >> /etc/passwd \
 && for user in sa-job sa-background sa-unpack sa-browser sa-egress; do echo "${user}:!:0::::::" >> /etc/shadow; done \
 && sed -i -E 's/^([^:]*:[^:]*:)[0-9]*:/\10:/' /etc/shadow \
 && mkdir -p /work /in /evidence /home/check /var/lib/sa-browser \
 && chmod 0555 /home/check \
 && chown 20200:20200 /evidence /var/lib/sa-browser \
 && chmod 0700 /var/lib/sa-browser \
 && chmod 0755 /opt/guest /opt/guest/sa-guest \
 && chmod 0644 /opt/guest/supervisor.ts /opt/guest/scrub.ts /opt/guest/browser.mjs /etc/systemd/system/sa-guest.service \
 && printf '%s\n' vsock vmw_vsock_virtio_transport > /etc/modules-load.d/sa-guest.conf \
 && printf '%s\n' 'kernel.unprivileged_userns_clone = 0' 'user.max_user_namespaces = 0' > /etc/sysctl.d/90-sa-guest.conf \
 && echo workroom > /etc/hostname \
 && systemctl set-default multi-user.target \
 && systemctl enable sa-guest.service \
 && for unit in getty.target getty@.service serial-getty@.service console-getty.service systemd-firstboot.service systemd-logind.service \
      systemd-timesyncd.service apt-daily.timer apt-daily-upgrade.timer dpkg-db-backup.timer e2scrub_all.timer e2scrub_reap.service fstrim.timer; do \
      ln -sf /dev/null "/etc/systemd/system/${unit}"; \
    done \
 && find / -xdev -perm /6000 -type f -exec chmod a-s {} + \
 && : > /etc/machine-id \
 && rm -rf /etc/*- /etc/apt/sources.list /usr/local/sbin/apt-install /var/lib/apt/lists/* /var/cache/* /var/log/* /var/lib/dpkg/*-old \
      /var/lib/systemd/catalog/database /tmp/* /root/.npm /root/.cache \
 && find / -xdev -depth -name __pycache__ -type d -exec rm -rf {} +

# What the runner boots, made from the guest's files: the kernel unpacked, the initrd, and an ext4 root filesystem
# whose every time is the commit's. e2fsprogs 1.47.2 from backports clamps the times it copies to its fixed clock,
# which the 1.47.0 in bookworm does not.
FROM debian AS disk
ARG SOURCE_DATE_EPOCH
ARG DEBIAN_SNAPSHOT=20261205T000000Z
ARG BUN_RELEASE=bun-v1.4.5
ARG FOUNDRY_RELEASE=v1.8.1
ARG SOLC_VERSION=0.8.36
RUN apt-install -t bookworm-backports e2fsprogs \
 && apt-install python3 zstd \
 && apt-get clean && rm -rf /var/lib/apt/lists/*
COPY deploy/runner/make-disk /usr/local/bin/make-disk
COPY --from=guest / /rootfs/
RUN DEBIAN_SNAPSHOT="${DEBIAN_SNAPSHOT}" BUN_RELEASE="${BUN_RELEASE}" FOUNDRY_RELEASE="${FOUNDRY_RELEASE}" SOLC_VERSION="${SOLC_VERSION}" make-disk /rootfs /out

FROM scratch AS image
COPY --from=disk /out/ /

# Not part of the image: QEMU and socat, for CI's check that the image boots as the runner boots it
# (deploy/runner/boot-check, test/runner-boot.ts).
FROM debian AS boot
RUN apt-install qemu-system-arm socat \
 && apt-get clean && rm -rf /var/lib/apt/lists/*
COPY deploy/runner/boot-check /usr/local/bin/boot-check
ENTRYPOINT ["/usr/local/bin/boot-check"]
