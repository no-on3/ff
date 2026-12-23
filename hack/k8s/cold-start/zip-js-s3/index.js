// The cold start benchmark's JavaScript with the AWS SDK's S3 client, made at load as a function's clients are.
const { S3Client } = require('@aws-sdk/client-s3');

const s3 = new S3Client({ region: 'us-east-1' });

exports.handler = async (event) => ({ message: `Hello ${event.name ?? 'world'}`, client: typeof s3.send });
