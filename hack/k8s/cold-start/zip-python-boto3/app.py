# The cold start benchmark's Python with boto3's S3 client, made at load as a function's clients are.
import boto3

s3 = boto3.client("s3", region_name="us-east-1")


def handler(event, context):
    return {"message": "Hello " + event.get("name", "world"), "client": type(s3).__name__}
