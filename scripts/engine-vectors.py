#!/usr/bin/env python3
"""
Write the test vectors that hold the Node scan engine to the Python one.

    python3 scripts/engine-vectors.py > __tests__/fixtures/engine-vectors.json

Every value is computed by the functions in driver/engine/ad600_native.py, the
implementation that was validated on hardware. __tests__/node-engine.test.js
feeds the same inputs to driver/node-engine/ and expects the same bytes. Run
this again only when the Python engine changes.

Deterministic: the inputs come from a fixed seed.
"""
import json, os, random, struct, sys, zlib

sys.path.insert(0, os.path.join(os.path.dirname(os.path.abspath(__file__)), "..", "driver", "engine"))
os.environ["AD600_SEQBASE"] = "chan"          # as ad600_console.py sets it
import ad600_native as n
import ad600_console as console

rnd = random.Random(600)
rb = lambda k: bytes(rnd.randrange(256) for _ in range(k))
hx = lambda b: b.hex()
out = {}

out["sk_util"] = [{"in": hx(b), "out": hx(n.sk_util(b))}
                  for b in [rb(36) for _ in range(40)] + [b"", rb(1), rb(200)]]

v = []
for _ in range(40):
    key, nonce, pos, data = rb(16), rb(8), rnd.choice([0, 1, 15, 16, 17, 4095, rnd.randrange(1 << 20)]), rb(rnd.randrange(1, 300))
    v.append({"key": hx(key), "nonce": hx(nonce), "pos": pos, "data": hx(data),
              "out": hx(n.aes_ctr_at(key, nonce, pos, data))})
out["aes_ctr_at"] = v

out["skip32"] = [{"key": hx(k), "block": b, "out": n.skip32(k, b, True)}
                 for k, b in [(rb(10), rnd.randrange(1 << 32)) for _ in range(40)]]
out["auth_tag"] = [{"key": hx(k), "msg": hx(m), "out": hx(n.acn_auth_tag(k, m)), "crc": zlib.crc32(m) & 0xffffffff}
                   for k, m in [(rb(16), rb(rnd.randrange(0, 400))) for _ in range(20)]]

out["dmp_pdu"] = [{"vector": vec, "addr": addr, "value": hx(val), "out": hx(n.dmp_pdu(vec, addr, val))}
                  for vec, addr, val in [(1, 0x0107010f, b""), (2, 0x01070470, b"\x01"), (7, 0x01090201, b""),
                                         (2, 0x0107010e, b"\x0f"), (2, 0x01000012, rb(31)), (2, 0x01200200, rb(4200))]]

cid_a, cid_b = rb(16), rb(16)
out["join"] = [{"src": hx(cid_a), "member": hx(cid_b), "chan": c, "out": hx(n.build_join(cid_a, cid_b, c))}
               for c in (0x8000, 0x8a30, 0xfff0)]
out["join_accept"] = [{"src": hx(cid_a), "leader": hx(cid_b), "leader_chan": 0x0001, "rel": r, "recip": 0x8a30,
                       "out": hx(n.build_join_accept(cid_a, cid_b, 0x0001, r, 0x8a30))} for r in (0, 1, 0xffff)]

v = []
for reliable, trailer in ((True, b"\xff\xff\x00\x00\x00\x00"), (True, b"\xff\xff\xff\xff\x00\x00"),
                          (False, b"\x00\x01\x00\x01\x00\x00"), (False, b"\xff\xff\xff\xff\x00\x00")):
    blocks = [n.client_block(1, 1, 0x0001, n.mgmt_ack(0x1234)), n.client_block(1, 0x102, 0, rb(40))]
    pkt = n.build_wrapper(cid_a, 0x8a30, 0x8a31, 0x8a32, 0x8a31, blocks, reliable, trailer)
    src, sdt = n.root_parse(pkt)
    f, ds, end = n.pdu_decode(sdt, 0)
    chan, total, rel, oldest, parsed = n.parse_wrapper(sdt[ds + 1:end])
    v.append({"src": hx(cid_a), "chan": 0x8a30, "total": 0x8a31, "rel": 0x8a32, "oldest": 0x8a31,
              "blocks": [hx(b) for b in blocks], "reliable": reliable, "trailer": hx(trailer), "out": hx(pkt),
              "parsed": [{"proto": p, "payload": hx(pl)} for p, pl in parsed]})
out["wrapper"] = v

out["mgmt"] = {"ack": hx(n.mgmt_ack(0x8a31)), "declare": hx(n.mgmt_proto()),
               "accept": hx(n.pdu_encode(0x0a, None, struct.pack(">I", 0x102), 1)),
               "disconnect": hx(n.pdu_encode(0x0c, None, struct.pack(">I", 0x102), 1)),
               "leaving": hx(n.pdu_encode(7, None, b"", 1))}

# the advert: built by the session class from module-level identity, so set that
console.WWB_CID = bytes.fromhex("a1b2c3d4000011dda000000eddcccccc")
console.MY_IP, console.SRC_PORT = "169.254.10.20", 64198
_s = console._SessionBase.__new__(console._SessionBase)
_s.cid = console.WWB_CID
_cidstr = console._SessionBase._build_slp(_s)
out["slp_advert"] = {"cid": hx(console.WWB_CID), "address": console.MY_IP, "port": console.SRC_PORT,
                     "cidstr": _cidstr, "out": hx(_s.slp_pkt)}

# the built-in scan set-up, and every rewrite of it
cmds = [bytes.fromhex(c) for c in console.INIT_COMMANDS]
out["init_commands"] = [hx(c) for c in cmds]
config = next(c for c in cmds if b"RF_SCAN:SCAN_START_FREQ" in c)
v = []
for comp, start, stop, rbw, mask in ((36, 470000, 1000000, 0, 0), (2, 470000, 524000, 200, 0x24),
                                     (14, 606000, 614000, 25, 0x02), (4, 174000, 2000000, 0, 0x7e)):
    b = n.rewrite_rt_compression(config, comp)
    b = n.rewrite_scan_range(b, start or None, stop or None)
    b = n.rewrite_scan_step_rbw(b, None, rbw or None)
    b = n.rewrite_curve_select(b, mask) if mask else b
    v.append({"comp": comp, "start": start, "stop": stop, "rbw": rbw, "mask": mask, "out": hx(b)})
out["rewrite_config"] = v
out["rewrite_scan_idx"] = [{"in": hx(c), "idx": i, "out": hx(n.rewrite_scan_idx(c, i))}
                           for c in cmds if b"RF_SCAN" in c for i in (0, 1, 9, 10, 15)]
out["wrapper_expect"] = [{"in": hx(c), "n": console.Ad600Console._wrapper_expect(c)[0],
                          "vec0": console.Ad600Console._wrapper_expect(c)[1],
                          "arm": console._is_arm_block(c),
                          "subs": [[k, i] for k, i in console._sub_identities(c)]} for c in cmds]

# the scan-data subscriptions, widened by the launcher for a scan outside 470-1000 MHz
import run_console
v = []
for start, stop in ((470000, 1000000), (0, 0), (174000, 216000), (1240000, 1260000), (174000, 2000000),
                    (900000, 1300000), (420000, 480000), (470000, 616000)):
    lo, hi = run_console.scan_data_range(start, stop)
    widened = run_console.with_scan_data_range(console.INIT_COMMANDS, lo, hi, n.pdu_decode)
    v.append({"start": start, "stop": stop, "lo": lo, "hi": hi, "out": list(widened)})
out["scan_data_range"] = v

# scan events, well-formed and not
def scan_event(curve, lo, hi, comp, levels, scan=0):
    key = ("RF_SCAN_DATA:RSSI/SCAN=%d/CURVE_IDX=%d/FREQ_IDX=%d-%d;%d" % (scan, curve, lo, hi, comp)).encode()
    body = bytes([4, 7]) + struct.pack(">H", len(key)) + key + bytes([0, 0, 0, scan, 2]) + struct.pack(">%dh" % len(levels), *levels)
    total = 2 + len(body)
    return bytes([0x70 | (total >> 8), total & 0xff]) + body
v = []
for curve, lo, hi, comp, count in ((1, 11840, 22640, 36, 301), (6, 22640, 33004, 36, 288), (3, 11840, 11844, 2, 3), (2, 12000, 12600, 2, 301)):
    ev = scan_event(curve, lo, hi, comp, [rnd.randrange(-1300, -200) for _ in range(count)])
    c, flo, fhi, amps = n.parse_rf_scan_data(ev)
    v.append({"in": hx(ev), "curve": c, "lo": flo, "hi": fhi, "tenths": [int(round(a * 10)) for a in amps]})
for junk in (rb(40), n.dmp_pdu(4, 0x01070137, b"\x0e"), b"\x70\x05\x04\x07\x00"):
    v.append({"in": hx(junk), "none": n.parse_rf_scan_data(junk) is None})
out["rf_scan_data"] = v

heads = [n.dmp_pdu(3, 0x01070470, b"\x01"), n.dmp_pdu(12, 0x01090201), bytes.fromhex("700609000002"),
         scan_event(1, 11840, 11848, 2, [-900] * 5), b"\x10\x30" + b"RF_SCAN_DATA" + rb(34), b"\x10\x06" + rb(4),
         rb(30), b"", n.dmp_pdu(3, 0x01000012, b"AD600") + b"\x10\x06\x01\x00\x00\x24", b"\x70\x04\x05\x01"]
out["valid_head"] = [{"in": hx(h), "strict": n._valid_dmp_head(h, len(h)), "loose": n._valid_dmp_head(h, len(h), True),
                      "short": n._valid_dmp_head(h, max(0, len(h) - 1))} for h in heads]

# finding a block in the stream when the running position has drifted
v = []
for drift in (0, 16, -16, 48, 700, -64, 2047, 2048, -65):
    key, nonce, true_pos = rb(16), rb(8), 4096 + rnd.randrange(4096)
    pt = n.dmp_pdu(3, 0x01070470 + rnd.randrange(6), bytes([rnd.randrange(2)]))
    ct = n.aes_ctr_at(key, nonce, true_pos, pt)
    pos, got = n.find_ctr_pos(key, nonce, ct, true_pos - drift)
    v.append({"key": hx(key), "nonce": hx(nonce), "ct": hx(ct), "hint": true_pos - drift,
              "pos": pos, "out": hx(got) if got is not None else None})
out["find_ctr_pos"] = v

json.dump(out, sys.stdout, indent=0, sort_keys=True)
sys.stdout.write("\n")
