import { signB64, utf8ToBytes, type IdentityKeyPair, type RelayClientToServerMessage } from '@pi-go/protocol';

export function startPresence(ws: WebSocket, identity: IdentityKeyPair, hostIds: string[], discover: boolean) {
  ws.send(JSON.stringify({
    type: 'client_presence_init', clientPubKey: identity.publicKey, hostIds, discover
  } satisfies RelayClientToServerMessage));
}

export function answerPresenceChallenge(ws: WebSocket, identity: IdentityKeyPair, nonce: string) {
  const signature = signB64(utf8ToBytes(`pigo-presence-v1|${nonce}|${identity.publicKey}`), identity.privateKey);
  ws.send(JSON.stringify({ type: 'client_presence_auth', signature } satisfies RelayClientToServerMessage));
}
