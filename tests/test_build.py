"""Check package contents, integrity, and the fresh-build requirement used by CI."""

import hashlib
import io
import json
import os
from pathlib import Path
import tarfile
import tempfile
import unittest
from unittest.mock import patch

import build


class PackageTests(unittest.TestCase):
    def setUp(self):
        temporary = tempfile.TemporaryDirectory(prefix="usd-wallet-package-")
        self.addCleanup(temporary.cleanup)
        self.root = Path(temporary.name)
        self.target = self.root / "target"
        for folder in ("frontend", "backend"):
            (self.root / folder).mkdir()
        self.manifest = {
            "module": {"id": "usd-wallet", "version": "9.8.7"},
            "catalog": {"module-type": "gadget", "platform": "pc"},
            "runtime": {"component": "backend/module.wasm"},
        }
        (self.root / "manifest.json").write_text(json.dumps(self.manifest))
        (self.root / "frontend/module.js").write_text("window.walletTest = true;\n")
        (self.root / "frontend/module.css").write_text(".wallet-test { display: block; }\n")
        self.prebuilt = b"\0asm\x0d\0\x01\0"
        self.compiled = self.prebuilt + b"\0\x02\x01x"  # A component with a custom section.
        (self.root / "backend/module.wasm").write_bytes(self.prebuilt)
        for context in (
            patch.object(build, "ROOT", self.root),
            patch.dict(os.environ, {"CARGO_TARGET_DIR": str(self.target)}),
        ):
            context.start()
            self.addCleanup(context.stop)

    def write_compiled(self, wasm):
        path = self.target / "wasm32-wasip2/release/usd_wallet.wasm"
        path.parent.mkdir(parents=True)
        path.write_bytes(wasm)

    def test_package_uses_fresh_component_and_contains_one_module(self):
        self.write_compiled(self.compiled)
        output = build.package(require_built=True)
        self.assertEqual(output.name, "usd-wallet-9.8.7.lsmod")
        with tarfile.open(fileobj=io.BytesIO(build.zstd_bytes(output.read_bytes()[52:], decompress=True))) as archive:
            self.assertEqual(archive.getnames(), build.MEMBERS)
            self.assertEqual(json.load(archive.extractfile("manifest.json")), self.manifest)
            self.assertEqual(archive.extractfile("backend/module.wasm").read(), self.compiled)
            for name in ("module.js", "module.css"):
                self.assertEqual(archive.extractfile(f"frontend/{name}").read(), (self.root / "frontend" / name).read_bytes())
        digest = hashlib.sha256(output.read_bytes()).hexdigest()
        self.assertEqual((output.parent / "SHA256SUMS").read_text(), f"{digest}  {output.name}\n")

    def test_ci_rejects_prebuilt_fallback(self):
        with self.assertRaises(FileNotFoundError):
            build.package(require_built=True)
        self.assertFalse((self.root / "dist").exists())

    def test_frontend_only_build_can_reuse_unified_component(self):
        output = build.package()
        build.verify(output)
        self.assertEqual((self.root / "backend/module.wasm").read_bytes(), self.prebuilt)

    def test_invalid_compiled_component_does_not_replace_prebuilt(self):
        self.write_compiled(b"not a WASI P2 component")
        with self.assertRaises(ValueError):
            build.package(require_built=True)
        self.assertEqual((self.root / "backend/module.wasm").read_bytes(), self.prebuilt)

    def test_tampered_package_fails_verification(self):
        output = build.package()
        damaged = bytearray(output.read_bytes())
        damaged[-1] ^= 1
        output.write_bytes(damaged)
        with self.assertRaises(AssertionError):
            build.verify(output)


if __name__ == "__main__":
    unittest.main()
