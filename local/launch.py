import sys
from pathlib import Path

sys.path.insert(0, str(Path(__file__).resolve().parent))

from teammate_link.hooks import main  # noqa: E402

sys.exit(main())
