# syntax=docker/dockerfile:1.7
FROM python:3.15-slim AS runtime
ENV PYTHONDONTWRITEBYTECODE=1 PYTHONUNBUFFERED=1 PIP_NO_CACHE_DIR=1
WORKDIR /app
COPY requirements.txt ./requirements.txt
RUN pip install -r requirements.txt
COPY app ./app
RUN mkdir -p /data && chown 10001 /data
ENV DATA_DIR=/data
VOLUME /data
RUN useradd --system --uid 10001 sandbox
USER sandbox
EXPOSE 8300
HEALTHCHECK --interval=15s --timeout=3s --start-period=10s --retries=3 \
  CMD python -c "import os, urllib.request; urllib.request.urlopen(f'http://127.0.0.1:{os.environ.get(\"PORT\", \"8300\")}/health', timeout=2)" || exit 1
# exec keeps uvicorn as PID 1 so SIGTERM reaches it; requests in flight get 20 s to finish.
CMD ["sh", "-c", "exec uvicorn app.main:app --host 0.0.0.0 --port ${PORT:-8300} --proxy-headers --timeout-graceful-shutdown 20"]
