# learnharness relay

A small, stateless WebSocket broker that lets a phone reach a learnharness desktop app through NAT. Anyone can self host it or use a public instance. It is built so you do not have to trust the operator: all application traffic is end-to-end encrypted between the phone and the desktop app, and the relay only forwards opaque bytes.

The protocol (pairing, enrollment, handshake, records) lives in `src/remote/protocol.ts` and is shared with the desktop app and the phone web app. The relay uses it only to verify identity proofs.

## Run

```
node relay/server.ts
```

Requires Node 24 and `npm ci --omit=dev` inside `relay/`. Or build the container from the repository root:

```
docker build -f relay/Dockerfile -t learnharness-relay .
docker run -p 8080:8080 learnharness-relay
```

Put it behind a TLS terminating reverse proxy and expose it as `wss://your.host/ws`. Health check: `GET /health`. The `relay-image.yml` workflow builds the same image for a fork and pushes it to its container registry. Pairing steps and the trust model are in the [phone setup guide](../docs/getting-started.md#continue-with-tutor-on-your-phone).

## Environment

- `PORT`: listen port, default `8080`.
- `TRUST_PROXY_HOPS`: number of trusted reverse proxies in front, default `0`. With `1` the rightmost `X-Forwarded-For` entry is used as the client IP for per-IP limits. Leave at `0` when clients connect directly, otherwise the header is attacker controlled.
- `SOURCE_URL`: link to the source of the running version, shown on `GET /`. The AGPL requires offering the source of a modified relay to its users. The container takes it as a build argument (`--build-arg SOURCE_URL=...`).

## Limits

Connections: 4000 global, 32 per IP. Rooms: 2000. Devices per room: 16. Messages per minute: 300 per device, 6000 per host. Frames: 64 KiB from devices, 96 KiB from hosts. Hello within 5 s, ping every 30 s with termination on a missed pong. Unauthenticated or malformed frames close the socket. There is no persistence.

## What the relay can and cannot see

It can see: the room id (the SHA-256 fingerprint of the desktop public key), device ids (fingerprints of device public keys), client IP addresses, connection timing, and message sizes.

It cannot see: request paths, headers, response bodies, chat content, or any plaintext. It cannot forge or alter messages undetected, because sessions use ECDH keys authenticated by signatures from pinned identity keys and AES-256-GCM records with strict counters. A malicious relay can drop, delay, or refuse to forward traffic, and can observe traffic metadata.

It logs one startup line and nothing else: no room ids, device ids, IPs, or bodies.

## Attribution

The relay design and the end-to-end encryption approach are adapted from remotty (AGPL-3.0). This relay is released under AGPL-3.0-only like the rest of learnharness; if you run a modified version as a network service, the license requires you to offer its source to users.
