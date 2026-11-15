import unittest
from archive_security import safe_private_blob_put_url


class ArchiveSecurityTests(unittest.TestCase):
    def setUp(self):
        self.owner = 'user:one'
        self.job = '4c1df6ee-40cf-4cf8-9f1a-6aa98697ab1e'
        self.path = f'/{self.owner}/outputs/{self.job}/0.mp4'
        self.base = f'https://abc123.private.blob.vercel-storage.com{self.path}?signed=1'

    def test_valid_scoped_private_url(self):
        self.assertTrue(safe_private_blob_put_url(self.base, self.owner, self.job, 0))

    def test_rejects_insecure_or_untrusted_destinations(self):
        self.assertFalse(safe_private_blob_put_url(self.base.replace('https:', 'http:'), self.owner, self.job, 0))
        self.assertFalse(safe_private_blob_put_url(self.base.replace('vercel-storage.com', 'vercel-storage.com.evil.org'), self.owner, self.job, 0))
        self.assertFalse(safe_private_blob_put_url('https://127.0.0.1:8080'+self.path+'?signed=1', self.owner, self.job, 0))
        self.assertFalse(safe_private_blob_put_url(self.base.replace('private.blob', 'public.blob'), self.owner, self.job, 0))
        self.assertFalse(safe_private_blob_put_url(self.base.replace('abc123.', 'abc123@'), self.owner, self.job, 0))

    def test_rejects_wrong_owner_or_index_and_missing_capability(self):
        self.assertFalse(safe_private_blob_put_url(self.base, 'another', self.job, 0))
        self.assertFalse(safe_private_blob_put_url(self.base, self.owner, self.job, 1))
        self.assertFalse(safe_private_blob_put_url(self.base.split('?')[0], self.owner, self.job, 0))
        self.assertFalse(safe_private_blob_put_url(self.base+'#fragment', self.owner, self.job, 0))


if __name__ == '__main__':
    unittest.main()
