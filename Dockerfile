FROM golang:1.27 AS build
WORKDIR /src
COPY go.mod go.sum ./
RUN go mod download
COPY . .
ARG VERSION=dev
RUN CGO_ENABLED=0 go build -trimpath -ldflags "-s -w -X github.com/tofugraph/tofugraph/internal/cli.Version=${VERSION}" -o /tofugraph ./cmd/tofugraph
RUN mkdir /data

FROM gcr.io/distroless/static-debian12:nonroot
COPY --from=build /tofugraph /tofugraph
COPY --from=build --chown=65532:65532 /data /data
ENV TOFUGRAPH_DB=/data/tofugraph.db TOFUGRAPH_ADDR=:8080
VOLUME /data
EXPOSE 8080
ENTRYPOINT ["/tofugraph"]
CMD ["serve"]
