@echo off
rem Builds and starts the MarketSphere stack with Docker Desktop. Output goes to docker-start.log.
rem First run: edit .env (copied from .env.example) and replace every "replace-with-..." value.
cd /d "%~dp0..\.."
if not exist .env copy .env.example .env
docker compose up -d --build > docker-start.log 2>&1
docker compose ps >> docker-start.log 2>&1
echo Done. Storefront: http://localhost:3300   API docs: http://localhost:4300/api/docs   Mail: http://localhost:8325
echo See docker-start.log for details.
