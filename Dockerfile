# Pi with File Guard installed, to try it in a clean environment.
#
#   docker build -t pi-file-guard .
#   docker run --rm -it -v "<a project folder>:/workspace" -v pi-file-guard-agent:/root/.pi/agent pi-file-guard
#
# This follows "Run Pi in plain Docker" in Pi's own docs. File Guard is loaded from
# /opt/pi-file-guard, a copy of the npm package built into the image, and is declared in the image's
# Pi settings. Settings and credentials made inside the container are kept between runs by the
# named volume.
FROM node:24-bookworm-slim

# The version File Guard was tested with. Pass --build-arg PI_VERSION=<version or latest> for another.
ARG PI_VERSION=1.11.0

RUN apt-get update \
  && apt-get install -y --no-install-recommends bash ca-certificates git ripgrep \
  && rm -rf /var/lib/apt/lists/*
RUN npm install -g --ignore-scripts @earendil-works/pi-coding-agent@${PI_VERSION}

# What the npm package holds, in the folder Pi loads it from. The folder `src` is copied on its
# own: given with the files in one COPY, Docker would copy its contents instead of the folder.
COPY index.ts package.json README.md LICENSE CHANGELOG.md /opt/pi-file-guard/
COPY src /opt/pi-file-guard/src
RUN pi install /opt/pi-file-guard

WORKDIR /workspace
ENTRYPOINT ["pi"]
