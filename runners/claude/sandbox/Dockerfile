FROM node:24-bookworm-slim@sha256:873f586f3794f52281bd039bf02c048a0be08fde619338f9941bad1eb6b34530 AS base
FROM base AS build
WORKDIR /src
RUN apt-get update && apt-get install -y --no-install-recommends \
    bison flex g++ libprotobuf-dev libnl-route-3-dev make pkg-config protobuf-compiler
ADD --checksum=sha256:c1e2dc57ff16254d7145935bee4a9148eb47a6b7da1b9e75336cec891be7ab10 https://codeload.github.com/google/nsjail/tar.gz/f78475530b46d0186111a9096b30725f816b55fe /nsjail.tar.gz
ADD --checksum=sha256:b9a99b91af7abc84664803709072ee7f6a787dd3f39686484503154d93ef8f33 https://codeload.github.com/google/kafel/tar.gz/76d0f41bf3eb5c4008713d64b9767b461a9129a3 /kafel.tar.gz
RUN tar -xzf /nsjail.tar.gz --strip-components=1 && mkdir -p kafel \
    && tar -xzf /kafel.tar.gz --strip-components=1 -C kafel && make -j2
FROM base AS dependencies
WORKDIR /opt/hive
COPY package.json package-lock.json ./
RUN npm ci --omit=dev --ignore-scripts --no-fund --no-audit
FROM base
WORKDIR /opt/hive
RUN apt-get update && apt-get install -y --no-install-recommends \
    busybox-static libprotobuf32 libnl-route-3-200 \
    && install -d -m 0700 /run/hive-tools
COPY --from=build /src/nsjail /usr/local/bin/nsjail
COPY --from=build /src/LICENSE /usr/share/doc/nsjail/LICENSE
COPY --from=build /src/kafel/LICENSE /usr/share/doc/kafel/LICENSE
COPY --from=dependencies /opt/hive/node_modules/zod node_modules/zod
COPY package.json ./
COPY sandbox/start.sh sandbox/shell.kafel sandbox/
RUN case "$(dpkg --print-architecture)" in \
    amd64) echo 'ALLOW { access,poll,vfork,getpgrp,arch_prctl,readlink,newstat,newlstat,pipe,dup2,open,unlink,mkdir,rename }' >> sandbox/shell.kafel ;; \
    arm64) : ;; *) exit 1 ;; esac && echo "DEFAULT ERRNO(1)" >> sandbox/shell.kafel
COPY src/workspace.ts src/tool-policy.ts src/http.ts src/
CMD ["node", "src/workspace.ts"]
