# Code that puts its own hook on Python's source loader as it loads, as some libraries do to rewrite modules.
from importlib.machinery import SourceFileLoader

source_to_code = SourceFileLoader.source_to_code


def hooked(self, data, path, *args, **kwargs):
    return source_to_code(self, data, path, *args, **kwargs)


SourceFileLoader.source_to_code = hooked


def handler(event, context):
    return {"kept": SourceFileLoader.source_to_code is hooked}
