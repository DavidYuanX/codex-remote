from pathlib import Path
from zipfile import ZIP_DEFLATED, ZipFile
import sys

if len(sys.argv) != 3:
    raise SystemExit("usage: zip-directory.py <source-dir> <output.zip>")
source = Path(sys.argv[1]).resolve()
output = Path(sys.argv[2]).resolve()
output.parent.mkdir(parents=True, exist_ok=True)
with ZipFile(output, "w", ZIP_DEFLATED) as archive:
    for file in sorted(source.rglob("*")):
        if file.is_file():
            archive.write(file, file.relative_to(source).as_posix())
