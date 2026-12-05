/* Disposable microVM init for the NTrace virtio-blk smoke test. */
#define _GNU_SOURCE
#include <fcntl.h>
#include <stdio.h>
#include <stdlib.h>
#include <sys/mount.h>
#include <sys/wait.h>
#include <unistd.h>

static void mount_checked(const char *target, const char *type)
{
	if (mount(type, target, type, 0, NULL) < 0) {
		perror(target);
		exit(EXIT_FAILURE);
	}
}

static void io_loop(void)
{
	void *page = NULL;
	int fd;

	while ((fd = open("/dev/vda", O_RDONLY | O_DIRECT)) < 0)
		usleep(100000);
	if (posix_memalign(&page, 4096, 4096))
		_exit(EXIT_FAILURE);

	for (unsigned int i = 0;; i++) {
		if (pread(fd, page, 4096, (i % 128) * 4096) != 4096) {
			perror("smoke pread");
			_exit(EXIT_FAILURE);
		}
		usleep(20000);
	}
}

static void connect_console(void)
{
	int console = open("/dev/console", O_RDWR);

	if (console < 0)
		return;
	for (int fd = 0; fd <= STDERR_FILENO; fd++)
		dup2(console, fd);
	if (console > STDERR_FILENO)
		close(console);
}

int main(void)
{
	mount_checked("/proc", "proc");
	mount_checked("/sys", "sysfs");
	mount_checked("/sys/kernel/tracing", "tracefs");
	mount_checked("/dev", "devtmpfs");
	connect_console();
	mount_checked("/run", "tmpfs");
	if (fork() == 0) {
		execl("/ntrace-agent", "ntrace-agent", NULL);
		perror("exec ntrace-agent");
		_exit(EXIT_FAILURE);
	}
	if (fork() == 0)
		io_loop();
	while (wait(NULL) > 0)
		;
	pause();
}
