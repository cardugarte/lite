FROM denoland/deno:2.9.10 AS builder
WORKDIR /app
COPY . .

RUN deno compile --allow-net --allow-read --allow-env --allow-write --include npm:@breeztech/breez-sdk-spark@0.29.0/nodejs --output main --target x86_64-unknown-linux-gnu src/main.ts

FROM debian:bookworm-slim AS final
WORKDIR /app

# Coolify runs its HTTP healthcheck with curl (falling back to wget) inside the
# container; the slim runtime image ships neither.
RUN apt-get update \
  && apt-get install -y --no-install-recommends curl \
  && rm -rf /var/lib/apt/lists/*

COPY --from=builder /app/main /app/main
COPY --from=builder /app/drizzle /app/drizzle
RUN chmod +x /app/main

EXPOSE 8080
CMD ["/app/main"]