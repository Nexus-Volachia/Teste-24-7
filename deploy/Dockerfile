FROM node:20-alpine
WORKDIR /app
COPY orchestrator.mjs .
ENV KAWA_STATE_DIR=/data \
    RUN_SECONDS=604800 \
    MAX_SESSIONS=4 \
    COMMENTS_DISABLED=1
VOLUME ["/data"]
CMD ["node", "orchestrator.mjs"]
