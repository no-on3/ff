# The functions' folder on the path, as Lambda has it, so that they find what they share.
import pathlib
import sys

sys.path.insert(0, str(pathlib.Path(__file__).parents[1] / "src"))
