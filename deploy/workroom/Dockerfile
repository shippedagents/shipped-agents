# syntax=docker/dockerfile:1.7
# The workroom image: where a hire's commands run, one container per workroom, started by the desk's docker launcher
# (src/workroom/docker.ts) with no network, a read-only root and uids of the workroom's own. Its supervisor is
# workroom/supervisor.ts, run by Node under tini.
#
# The base is pinned by digest and Debian's packages by a snapshot of its archive. Build it with
#
#   deploy/workroom/build.sh
#
# which pins BuildKit too and sets every time in the image to the commit's, so one commit always gives the same image
# id, the one CI tests. It loads the image as shipped-agents-workroom and prints that id: give it to the desk as
# SA_SHELL_IMAGE.
FROM node:24.23.0-bookworm-slim@sha256:f3690d9da7fcdea20facb2f14f08cbd0f6e442164d8b4bae44f11e850597b48f

# Debian's archive as it stood at this time. Moving it is how the image takes newer packages.
ARG DEBIAN_SNAPSHOT=20261205T000000Z

# bash, coreutils and util-linux come with the base. The job gets Python, SQLite and poppler's PDF tools besides;
# nothing that compiles, and nothing that reaches a network. Package managers go: there is no network to use them on.
# apt's lists and logs, Python's byte code, and the caches a package's install leaves (fontconfig's, ldconfig's,
# debconf's) are removed, since each would hold the time of the build.
RUN rm -f /etc/apt/sources.list.d/debian.sources \
 && for suite in bookworm bookworm-updates; do echo "deb [check-valid-until=no] http://snapshot.debian.org/archive/debian/${DEBIAN_SNAPSHOT} ${suite} main"; done > /etc/apt/sources.list \
 && echo "deb [check-valid-until=no] http://snapshot.debian.org/archive/debian-security/${DEBIAN_SNAPSHOT} bookworm-security main" >> /etc/apt/sources.list \
 && for try in 1 2 3; do \
      apt-get update -o Acquire::Retries=3 \
      && apt-get install -y --no-install-recommends -o Acquire::Retries=3 tini procps python3 sqlite3 poppler-utils \
      && break; \
      [ "$try" = 3 ] && exit 1; sleep 30; \
    done \
 && apt-get clean \
 && rm -rf /etc/apt/sources.list /var/lib/apt/lists/* /var/cache/* /var/log/* /var/lib/dpkg/*-old \
 && find / -xdev -depth -name __pycache__ -type d -exec rm -rf {} + \
 && rm -rf /usr/local/lib/node_modules /usr/local/bin/npm /usr/local/bin/npx /usr/local/bin/corepack /opt/yarn-* /usr/local/bin/yarn /usr/local/bin/yarnpkg

COPY supervisor.ts scrub.ts /opt/workroom/

# The supervisor runs as root without CAP_DAC_OVERRIDE, so its folder needs its x bit like anyone's: modes are set here
# rather than by COPY --chmod, which gives the folders it makes the file's mode. /home/check is the acceptance checks'
# HOME: empty, and root's, so no check leaves anything there for the next. Last, no file keeps a setuid or setgid
# bit, so no program in the image runs as anyone but its caller.
RUN chmod 0755 /opt/workroom \
 && chmod 0644 /opt/workroom/supervisor.ts /opt/workroom/scrub.ts \
 && mkdir -m 0555 /home/check \
 && find / -xdev -perm /6000 -type f -exec chmod a-s {} +

ENTRYPOINT ["/usr/bin/tini", "--", "/usr/local/bin/node", "--disable-warning=ExperimentalWarning", "/opt/workroom/supervisor.ts"]
