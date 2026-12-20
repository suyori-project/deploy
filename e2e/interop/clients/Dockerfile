FROM docker.io/library/python:3.13.18-slim-bookworm@sha256:e7eb637a371cde6969075753238611dfda78dc9eeea4b5790708ebf4f1addee7
WORKDIR /probe
COPY requirements.txt .
RUN python -m pip install --disable-pip-version-check --no-cache-dir --only-binary=:all: --require-hashes -r requirements.txt
RUN apt-get update && apt-get install -y --no-install-recommends ffmpeg rclone ca-certificates \
    && rm -rf /var/lib/apt/lists/*
COPY *.py ./
USER 65532:65532
ENTRYPOINT ["python", "-B", "probe.py"]
