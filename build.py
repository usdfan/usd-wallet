"""Build the dual-platform USD Wallet LSMOD3 package from its WASI P2 component."""

from __future__ import annotations

import argparse
import hashlib
import io
import json
import os
import struct
import subprocess
import sys
import tarfile
from pathlib import Path


ROOT = Path(__file__).resolve().parent
MEMBERS = sorted([
    "backend",
    "frontend",
    "manifest.json",
    "backend/module.wasm",
    "frontend/module.css",
    "frontend/module.js",
])
sys.path.insert(0, str(ROOT / ".build"))
try:
    import zstandard as zstd  # noqa: E402
except ImportError:
    zstd = None


def zstd_bytes(data: bytes, decompress: bool = False) -> bytes:
    if zstd is not None:
        if decompress:
            return zstd.ZstdDecompressor().decompress(data)
        return zstd.ZstdCompressor(level=19).compress(data)
    operation = "zstdDecompressSync" if decompress else "zstdCompressSync"
    script = (
        "const fs=require('fs'),z=require('zlib');"
        f"process.stdout.write(z.{operation}(fs.readFileSync(0)));"
    )
    return subprocess.run(["node", "-e", script], input=data, capture_output=True, check=True).stdout


def package(require_built: bool = False) -> Path:
    manifest = json.loads((ROOT / "manifest.json").read_text(encoding="utf-8"))
    module_id = manifest["module"]["id"]
    assert manifest["runtime"]["component"] == "backend/module.wasm"

    target = Path(os.environ.get("CARGO_TARGET_DIR", str(ROOT / "target")))
    compiled_wasm = target / "wasm32-wasip2" / "release" / "usd_wallet.wasm"
    installed_wasm = ROOT / "backend" / "module.wasm"
    if compiled_wasm.is_file():
        wasm = compiled_wasm.read_bytes()
    elif not require_built and installed_wasm.is_file():
        wasm = installed_wasm.read_bytes()
    else:
        raise FileNotFoundError(f"WASM component missing: {compiled_wasm}")
    if wasm[:8] != b"\0asm\x0d\0\x01\0":
        raise ValueError("WASI P2 component expected")
    installed_wasm.parent.mkdir(exist_ok=True)
    installed_wasm.write_bytes(wasm)

    tar_buffer = io.BytesIO()
    with tarfile.open(fileobj=tar_buffer, mode="w", format=tarfile.USTAR_FORMAT) as archive:
        for name in MEMBERS:
            if name in ("backend", "frontend"):
                info = tarfile.TarInfo(name)
                info.type = tarfile.DIRTYPE
                info.mode = 0o755
                info.mtime = 0
                archive.addfile(info)
                continue
            data = (ROOT / name).read_bytes()
            info = tarfile.TarInfo(name)
            info.size = len(data)
            info.mode = 0o644
            info.mtime = 0
            archive.addfile(info, io.BytesIO(data))

    compressed = zstd_bytes(tar_buffer.getvalue())
    envelope = b"LSMOD3\0\0" + struct.pack(">HHQ", 3, 0, len(compressed)) + hashlib.sha256(compressed).digest()
    output = ROOT / "dist" / f"{module_id}-{manifest['module']['version']}.lsmod"
    output.parent.mkdir(exist_ok=True)
    output.write_bytes(envelope + compressed)
    verify(output)
    digest = hashlib.sha256(output.read_bytes()).hexdigest()
    (output.parent / "SHA256SUMS").write_text(f"{digest}  {output.name}\n", encoding="utf-8")
    print(f"{output.name}: {output.stat().st_size} bytes; SHA-256 {digest}")
    return output


def verify(path: Path) -> None:
    data = path.read_bytes()
    assert data[:8] == b"LSMOD3\0\0"
    version, reserved, compressed_len = struct.unpack(">HHQ", data[8:20])
    assert (version, reserved, compressed_len) == (3, 0, len(data) - 52)
    assert data[20:52] == hashlib.sha256(data[52:]).digest()
    tar_data = zstd_bytes(data[52:], decompress=True)
    with tarfile.open(fileobj=io.BytesIO(tar_data), mode="r:") as archive:
        assert archive.getnames() == MEMBERS
        wasm = archive.extractfile("backend/module.wasm").read()
        assert wasm[:8] == b"\0asm\x0d\0\x01\0", "WASI P2 component expected"


if __name__ == "__main__":
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("--require-built", action="store_true", help="Require compiled output; never reuse backend/module.wasm")
    args = parser.parse_args()
    package(require_built=args.require_built)
