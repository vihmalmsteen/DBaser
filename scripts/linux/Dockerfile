# Pacote Linux (linux-x64, glibc) do DBaser, montado e testado num Linux de verdade. O node_modules do Windows só tem os binários
# nativos de Windows (DuckDB, lz4); aqui o `npm ci` instala os de Linux, a suíte de testes roda neste sistema e o .vsix sai com eles.
#
#   npm run package:linux-x64   → dbaser-linux-x64-<versão>.vsix na raiz do projeto (testes unitários incluídos)
#   npm run test:linux          → além disso, as suítes de integração, pipeline e pastas num VS Code Linux (baixado), contra o pacote
#
# Os testes que precisam dos bancos do Docker (npm run test:db) se pulam sozinhos aqui dentro; os do Python usam um venv com pandas e
# pyarrow, para passar também pelo caminho em Parquet.
FROM node:24-bookworm AS build
RUN apt-get update && apt-get install -y --no-install-recommends python3-venv && rm -rf /var/lib/apt/lists/* \
  && python3 -m venv /opt/py && /opt/py/bin/pip install --no-cache-dir --quiet pandas pyarrow
ENV DBASER_TEST_PYTHON=/opt/py/bin/python
WORKDIR /src
COPY package.json package-lock.json ./
# sem scripts de instalação, como no Windows: o ssh2 usa o próprio JavaScript e não leva os opcionais compilados (cpu-features,
# sshcrypto, com fontes e intermediários do compilador), e os dois pacotes saem com o mesmo conteúdo
RUN npm ci --no-audit --no-fund --ignore-scripts
COPY . .
RUN npm test
RUN npx vsce package --target linux-x64

FROM scratch AS out
COPY --from=build /src/*.vsix /

# Integração num VS Code Linux de verdade (tela virtual), contra o pacote descompactado, como ele é instalado.
FROM build AS integration
RUN apt-get update && apt-get install -y --no-install-recommends xvfb xauth unzip libnss3 libatk1.0-0 libatk-bridge2.0-0 libgtk-3-0 \
    libgbm1 libasound2 libxss1 libsecret-1-0 libxkbfile1 libdrm2 libxcomposite1 libxdamage1 libxrandr2 libcups2 \
  && rm -rf /var/lib/apt/lists/* \
  && mkdir /vsix && unzip -q /src/dbaser-linux-x64-*.vsix -d /vsix && chown -R node:node /src /vsix
USER node
ENV DBASER_EXTENSION_PATH=/vsix/extension
# dentro do Docker o sandbox do Chrome não sobe e o /dev/shm é pequeno
ENV DBASER_VSCODE_ARGS="--no-sandbox --disable-gpu --disable-dev-shm-usage"
RUN xvfb-run -a npm run test:integration
RUN xvfb-run -a npm run test:pipeline
RUN xvfb-run -a npm run test:pipeline-data
RUN xvfb-run -a npm run test:folders
RUN xvfb-run -a npm run test:connections
RUN xvfb-run -a npm run test:files
RUN xvfb-run -a npm run test:dashboard
