ARG BASE
FROM $BASE
LABEL doorman-e2e=1
COPY setup.sh /tmp/setup.sh
RUN sh /tmp/setup.sh
USER tester
RUN curl -fsSL https://claude.ai/install.sh | bash
