import sys
from pathlib import Path

sys.path.insert(0, str(Path(__file__).resolve().parent))

from teammate_link.server import main  # noqa: E402

main()
