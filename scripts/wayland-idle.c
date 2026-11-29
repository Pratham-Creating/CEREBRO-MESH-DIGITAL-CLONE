#define _POSIX_C_SOURCE 200809L
#include <errno.h>
#include <poll.h>
#include <signal.h>
#include <stdbool.h>
#include <stdio.h>
#include <stdlib.h>
#include <string.h>
#include <unistd.h>
#include <wayland-client.h>
#include "ext-idle-notify-v1-client-protocol.h"

static volatile sig_atomic_t running = 1;
static struct wl_seat *seat = NULL;
static struct ext_idle_notifier_v1 *idle_notifier = NULL;

static void handle_signal(int sig) {
  (void)sig;
  running = 0;
}

static void handle_idled(void *data, struct ext_idle_notification_v1 *notification) {
  (void)data;
  (void)notification;
  printf("idled\n");
  fflush(stdout);
}

static void handle_resumed(void *data, struct ext_idle_notification_v1 *notification) {
  (void)data;
  (void)notification;
  printf("resumed\n");
  fflush(stdout);
}

static const struct ext_idle_notification_v1_listener notification_listener = {
  .idled = handle_idled,
  .resumed = handle_resumed,
};

static void registry_global(void *data, struct wl_registry *registry, uint32_t name,
                            const char *interface, uint32_t version) {
  (void)data;
  if (strcmp(interface, wl_seat_interface.name) == 0 && seat == NULL) {
    uint32_t bind_ver = version < 1 ? version : 1;
    seat = wl_registry_bind(registry, name, &wl_seat_interface, bind_ver);
  } else if (strcmp(interface, ext_idle_notifier_v1_interface.name) == 0 && idle_notifier == NULL) {
    uint32_t bind_ver = version < 1 ? version : 1;
    idle_notifier = wl_registry_bind(registry, name, &ext_idle_notifier_v1_interface, bind_ver);
  }
}

static void registry_global_remove(void *data, struct wl_registry *registry, uint32_t name) {
  (void)data;
  (void)registry;
  (void)name;
}

static const struct wl_registry_listener registry_listener = {
  .global = registry_global,
  .global_remove = registry_global_remove,
};

int main(int argc, char **argv) {
  uint32_t timeout_ms = 1000;
  if (argc > 1) {
    long parsed = strtol(argv[1], NULL, 10);
    if (parsed > 0 && parsed <= 3600000) {
      timeout_ms = (uint32_t)parsed;
    }
  }

  signal(SIGINT, handle_signal);
  signal(SIGTERM, handle_signal);
  signal(SIGPIPE, SIG_IGN);

  struct wl_display *display = wl_display_connect(NULL);
  if (!display) {
    fprintf(stderr, "Failed to connect to Wayland display\n");
    return 1;
  }

  struct wl_registry *registry = wl_display_get_registry(display);
  wl_registry_add_listener(registry, &registry_listener, NULL);
  wl_display_roundtrip(display);

  if (!seat || !idle_notifier) {
    fprintf(stderr, "Wayland compositor missing wl_seat or ext_idle_notifier_v1\n");
    wl_registry_destroy(registry);
    wl_display_disconnect(display);
    return 2;
  }

  struct ext_idle_notification_v1 *notification =
      ext_idle_notifier_v1_get_idle_notification(idle_notifier, timeout_ms, seat);
  ext_idle_notification_v1_add_listener(notification, &notification_listener, NULL);
  wl_display_roundtrip(display);

  printf("ready\n");
  fflush(stdout);

  int wl_fd = wl_display_get_fd(display);
  while (running) {
    while (wl_display_prepare_read(display) != 0) {
      if (wl_display_dispatch_pending(display) < 0) {
        running = 0;
        break;
      }
    }
    if (!running) {
      wl_display_cancel_read(display);
      break;
    }
    if (wl_display_flush(display) < 0 && errno != EAGAIN) {
      wl_display_cancel_read(display);
      break;
    }

    struct pollfd fds[2] = {
      { .fd = wl_fd, .events = POLLIN },
      { .fd = STDIN_FILENO, .events = POLLHUP | POLLERR },
    };

    int ret = poll(fds, 2, -1);
    if (ret < 0) {
      wl_display_cancel_read(display);
      if (errno == EINTR) continue;
      break;
    }

    if (fds[1].revents & (POLLHUP | POLLERR | POLLNVAL)) {
      wl_display_cancel_read(display);
      break;
    }

    if (fds[0].revents & POLLIN) {
      if (wl_display_read_events(display) < 0) break;
      if (wl_display_dispatch_pending(display) < 0) break;
    } else {
      wl_display_cancel_read(display);
    }
  }

  ext_idle_notification_v1_destroy(notification);
  ext_idle_notifier_v1_destroy(idle_notifier);
  wl_seat_destroy(seat);
  wl_registry_destroy(registry);
  wl_display_disconnect(display);
  return 0;
}
