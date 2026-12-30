"""Normalize a PDF for extraction: decrypt and remove page rotation flags.

Usage: python preprocess_pdf.py <source.pdf> <output.pdf>
Password: QBR_PDF_PASSWORD environment variable (never a command-line arg).

Prints one JSON object on stdout:
  {"ok": true, "needsPreprocess": false}
  {"ok": true, "needsPreprocess": true, "encrypted": true, "rotations": [..]}
  {"ok": false, "error": "..."}
"""
import json
import os
import sys

import pymupdf


def fail(message):
    print(json.dumps({"ok": False, "error": message}, ensure_ascii=False))
    sys.exit(2)


def main():
    if len(sys.argv) != 3:
        fail("usage: preprocess_pdf.py <source.pdf> <output.pdf>")
    source, destination = sys.argv[1], sys.argv[2]
    password = os.environ.get("QBR_PDF_PASSWORD", "")
    try:
        doc = pymupdf.open(source)
    except Exception as error:  # noqa: BLE001
        fail(f"打开 PDF 失败: {error}")

    encrypted = bool(doc.is_encrypted)
    if doc.needs_pass:
        if not password:
            fail("PDF 已加密，请填写密码")
        if not doc.authenticate(password):
            fail("PDF 密码不正确")

    rotations = [
        index + 1
        for index, page in enumerate(doc)
        if int(page.rotation or 0) % 360 != 0
    ]
    if not encrypted and not rotations:
        print(
            json.dumps(
                {"ok": True, "needsPreprocess": False, "pages": int(doc.page_count)},
                ensure_ascii=False,
            )
        )
        return

    try:
        for page in doc:
            if int(page.rotation or 0) % 360 != 0:
                page.set_rotation(0)
        doc.save(
            destination,
            encryption=pymupdf.PDF_ENCRYPT_NONE,
            garbage=3,
            deflate=True,
        )
    except Exception as error:  # noqa: BLE001
        fail(f"生成规范化 PDF 失败: {error}")
    finally:
        doc.close()

    print(
        json.dumps(
            {
                "ok": True,
                "needsPreprocess": True,
                "encrypted": encrypted,
                "rotations": rotations,
                "pages": int(doc.page_count),
            },
            ensure_ascii=False,
        )
    )


if __name__ == "__main__":
    main()
