FROM python:3.12-slim
WORKDIR /app
COPY server.py index.html catalog.json ./
ENV PORT=8080 DB_PATH=/data/prices.db PYTHONUNBUFFERED=1
VOLUME /data
EXPOSE 8080
RUN useradd -r -u 10001 app && mkdir -p /data && chown app /data
USER app
CMD ["python", "server.py"]
