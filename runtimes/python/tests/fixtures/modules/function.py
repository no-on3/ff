from lib import greet


def handler(event, context):
    return {"message": greet.hello(event.get("name", "FF"))}
