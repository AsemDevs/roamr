// Preloaded into roamr under test: any network use throws.
import dgram from "node:dgram";
import dns from "node:dns";
import http from "node:http";
import http2 from "node:http2";
import https from "node:https";
import { syncBuiltinESMExports } from "node:module";
import net from "node:net";
import tls from "node:tls";

const deny = (what) => () => {
  throw new Error(`network use in roamr: ${what}`);
};
net.connect = net.createConnection = deny("net.connect");
net.Socket.prototype.connect = deny("net.Socket.connect");
tls.connect = deny("tls.connect");
http.request = http.get = deny("http.request");
https.request = https.get = deny("https.request");
dns.lookup = dns.resolve = deny("dns");
http2.connect = deny("http2.connect");
dgram.createSocket = deny("dgram.createSocket");
globalThis.fetch = deny("fetch");
syncBuiltinESMExports();
