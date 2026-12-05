package main

import (
	"context"
	"errors"
	"fmt"
	"io"
	"net"
	"net/netip"
	"strconv"
	"strings"
	"testing"
	"time"

	"github.com/amnezia-vpn/amneziawg-go/v3/conn"
	"github.com/amnezia-vpn/amneziawg-go/v3/device"
	"github.com/amnezia-vpn/amneziawg-go/v3/tun/netstack"
	"golang.org/x/crypto/curve25519"
)

func TestAWG31Wire(t *testing.T) {
	for _, compatible := range []bool{true, false} {
		t.Run(strconv.FormatBool(compatible), func(t *testing.T) {
			header := strings.Repeat("3a", 32)
			newPeer := func(local, remote string, localKey, remoteKey byte, protection, setup string) *netstack.Net {
				t.Helper()
				tun, network, err := netstack.CreateNetTUN([]netip.Addr{netip.MustParseAddr(local)}, nil, 1280)
				if err != nil {
					t.Fatal(err)
				}
				dev := device.NewDevice(tun, conn.NewDefaultBind(), device.NewLogger(device.LogLevelSilent, ""))
				t.Cleanup(dev.Close)
				remotePrivate := strings.Repeat(string(remoteKey), 32)
				public, err := curve25519.X25519([]byte(remotePrivate), curve25519.Basepoint)
				if err != nil {
					t.Fatal(err)
				}
				values := []string{fmt.Sprintf("%s=%x", "private_key", strings.Repeat(string(localKey), 32)),
					"header_protection_key=" + protection, "content_padding_addition=8-24", "random_trailers=1"}
				config := strings.Join(values, "\n") + "\n"
				config += "h1=10000001\nh2=10000002\nh3=10000003\nh4=10000004\ns1=32\ns2=64\ns3=16\ns4=16\n"
				deviceSetup, peerSetup, _ := strings.Cut(setup, "|")
				config += deviceSetup + fmt.Sprintf("public_key=%x\npreshared_key=%s\nallowed_ip=%s/32\n",
					public, strings.Repeat("4b", 32), remote) + peerSetup
				if err := dev.IpcSet(config); err != nil {
					t.Fatal(err)
				}
				if err := dev.Up(); err != nil {
					t.Fatal(err)
				}
				return network
			}
			udp, err := net.ListenPacket("udp4", "127.0.0.1:0")
			if err != nil {
				t.Fatal(err)
			}
			port := udp.LocalAddr().(*net.UDPAddr).Port
			udp.Close()
			server := newPeer("192.0.2.1", "192.0.2.2", 'a', 'b', header, fmt.Sprintf("listen_port=%d\n|", port))
			listener, err := server.ListenTCP(&net.TCPAddr{IP: net.IPv4(192, 0, 2, 1), Port: 8080})
			if err != nil {
				t.Fatal(err)
			}
			defer listener.Close()
			if !compatible {
				header = strings.Repeat("5c", 32)
			}
			client := newPeer("192.0.2.2", "192.0.2.1", 'b', 'a', header,
				fmt.Sprintf("|endpoint=127.0.0.1:%d\n", port))
			go func() {
				if peer, err := listener.Accept(); err == nil {
					defer peer.Close()
					_, _ = io.WriteString(peer, "AWG 3.1")
				}
			}()
			ctx, cancel := context.WithTimeout(context.Background(), 3*time.Second)
			defer cancel()
			peer, err := client.DialContext(ctx, "tcp4", "192.0.2.1:8080")
			if !compatible {
				if peer != nil {
					peer.Close()
				}
				if !errors.Is(err, context.DeadlineExceeded) {
					t.Fatalf("mismatched header key: got %v, want deadline", err)
				}
				return
			}
			if err != nil {
				t.Fatal(err)
			}
			defer peer.Close()
			_ = peer.SetReadDeadline(time.Now().Add(time.Second))
			payload, err := io.ReadAll(peer)
			if err != nil || string(payload) != "AWG 3.1" {
				t.Fatalf("transport frame: %q, %v", payload, err)
			}
		})
	}
}
