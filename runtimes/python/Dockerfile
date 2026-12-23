# FF function runtime for Python (runtime protocol v4).
# Build:  docker build -t ff-runtime-python:3.13-v4 runtimes/python
# The runtime uses only the standard library, and nothing is installed when a
# function starts: functions ship their dependencies in their package, as on
# AWS Lambda. Debian (glibc), so manylinux wheels built for Lambda work.
FROM python:3.13-slim
LABEL org.opencontainers.image.title="ff-runtime-python" \
      org.opencontainers.image.description="FF function runtime for Python, protocol v4"
# Debian's fixes published since the image: every package upgraded from Debian's archive at each build, which the
# image scan (hack/ci.sh) checks.
RUN apt-get update -qq && DEBIAN_FRONTEND=noninteractive apt-get upgrade -y -qq && rm -rf /var/lib/apt/lists/*
WORKDIR /opt/ff
COPY ff_runtime ./ff_runtime
# pip, which nothing here runs: functions ship their dependencies in their package, and nothing can be installed
# on a read-only root. The packages pip vendors carry advisories that the image scan reports (hack/ci.sh).
RUN python -m pip uninstall -y -q pip && rm -rf /usr/local/lib/python3.13/ensurepip
# The root filesystem is read-only at run time, and Python keeps nothing it compiles there: the runtime's code and
# Python's own library compiled now, as the base image holds none of the library's bytecode, and each start would
# compile the modules of it that the runtime and a function import: at 128 MB in gVisor, the runtime's own start is
# 370 ms shorter, and boto3 loads within the 10 s limit 19 times of 20 against 8. Hash-based and unchecked, as
# `ff package` compiles a package: what the image holds never changes.
RUN python -m compileall -q -j 0 --invalidation-mode unchecked-hash ff_runtime /usr/local/lib/python3.13
ENV PYTHONDONTWRITEBYTECODE=1 \
    PYTHONUNBUFFERED=1 \
    PYTHONPATH=/opt/ff \
    LAMBDA_TASK_ROOT=/var/task \
    FF_HANDLER=function.handler \
    PORT=8080
# Non-root, numeric so Kubernetes runAsNonRoot can verify it.
USER 10001:10001
EXPOSE 8080
CMD ["python", "-P", "-m", "ff_runtime.main"]
