import 'dart:async';

import 'package:flutter/material.dart';
import 'package:provider/provider.dart';
import 'package:spotterfy_app/models/track_model.dart';
import 'package:spotterfy_app/providers/player_provider.dart';
import 'package:spotterfy_app/services/api_service.dart';
import 'package:spotterfy_app/theme/app_theme.dart';
import 'package:spotterfy_app/widgets/track_tile.dart';

class YtSearchScreen extends StatefulWidget {
  const YtSearchScreen({super.key});

  @override
  State<YtSearchScreen> createState() => _YtSearchScreenState();
}

class _YtSearchScreenState extends State<YtSearchScreen> {
  final TextEditingController _controller = TextEditingController();
  final FocusNode _focusNode = FocusNode();
  Timer? _debounce;
  List<TrackModel> _results = [];
  bool _loading = false;
  String? _error;
  int _requestSequence = 0;

  @override
  void initState() {
    super.initState();
    WidgetsBinding.instance.addPostFrameCallback((_) {
      if (mounted) _focusNode.requestFocus();
    });
  }

  @override
  void dispose() {
    _debounce?.cancel();
    _controller.dispose();
    _focusNode.dispose();
    super.dispose();
  }

  bool _isYoutubeUrl(String value) {
    final uri = Uri.tryParse(value.trim());
    return uri != null &&
        (uri.host == 'youtu.be' || uri.host.endsWith('youtube.com'));
  }

  void _onQueryChanged(String value) {
    _debounce?.cancel();
    _requestSequence++;
    final query = value.trim();
    if (query.length < 2) {
      setState(() {
        _results = [];
        _loading = false;
        _error = null;
      });
      return;
    }
    // Show progress while the debounce timer runs so typing feels responsive.
    setState(() {
      _loading = true;
      _error = null;
    });
    _debounce = Timer(const Duration(milliseconds: 350), () {
      _search(query);
    });
  }

  Future<void> _search(String query) async {
    final q = query.trim();
    if (q.isEmpty) return;
    final request = ++_requestSequence;
    if (mounted) {
      setState(() {
        _loading = true;
        _error = null;
      });
    }
    try {
      List<TrackModel>? tracks;
      if (_isYoutubeUrl(q)) {
        final track = await ApiService.resolveYoutubeTrack(q);
        tracks = track == null ? null : [track];
      } else {
        tracks = await ApiService.searchTracks(q, limit: 20);
      }
      if (!mounted || request != _requestSequence) return;
      if (_controller.text.trim() != q) return;
      setState(() {
        if (tracks == null) {
          _results = [];
          _error = 'Could not load YouTube results. Try again.';
        } else {
          _results = tracks;
          _error = tracks.isEmpty
              ? 'No YouTube results. Try a different search.'
              : null;
        }
      });
    } catch (_) {
      if (!mounted || request != _requestSequence) return;
      setState(() {
        _results = [];
        _error = 'Could not load YouTube results. Try again.';
      });
    } finally {
      if (mounted && request == _requestSequence) {
        setState(() => _loading = false);
      }
    }
  }

  void _clear() {
    _debounce?.cancel();
    _requestSequence++;
    _controller.clear();
    setState(() {
      _results = [];
      _loading = false;
      _error = null;
    });
    _focusNode.requestFocus();
  }

  @override
  Widget build(BuildContext context) {
    return Scaffold(
      backgroundColor: SpotterfyTheme.background,
      appBar: AppBar(
        backgroundColor: Colors.transparent,
        elevation: 0,
        title: const Text(
          'Search YouTube',
          style: TextStyle(
            color: SpotterfyTheme.primary,
            fontWeight: FontWeight.bold,
          ),
        ),
      ),
      body: Column(
        children: [
          Padding(
            padding: const EdgeInsets.fromLTRB(16, 4, 16, 12),
            child: TextField(
              controller: _controller,
              focusNode: _focusNode,
              onChanged: _onQueryChanged,
              textInputAction: TextInputAction.search,
              style: const TextStyle(color: Colors.white),
              decoration: InputDecoration(
                hintText: 'Search songs on YouTube',
                hintStyle: const TextStyle(color: SpotterfyTheme.muted),
                prefixIcon: const Icon(Icons.search, color: SpotterfyTheme.primary),
                suffixIcon: _controller.text.isNotEmpty
                    ? IconButton(
                        icon: const Icon(Icons.clear, color: SpotterfyTheme.muted),
                        onPressed: _clear,
                        tooltip: 'Clear search',
                      )
                    : null,
              ),
            ),
          ),
          if (_loading)
            const LinearProgressIndicator(
              color: SpotterfyTheme.primary,
              backgroundColor: SpotterfyTheme.surface,
            ),
          Expanded(child: _buildBody()),
        ],
      ),
    );
  }

  Widget _buildBody() {
    if (_error != null && _results.isEmpty) {
      return Center(
        child: Padding(
          padding: const EdgeInsets.all(24),
          child: Text(
            _error!,
            style: const TextStyle(color: Colors.redAccent, fontSize: 13),
            textAlign: TextAlign.center,
          ),
        ),
      );
    }
    if (_results.isEmpty) {
      return Center(
        child: Padding(
          padding: const EdgeInsets.all(24),
          child: Column(
            mainAxisAlignment: MainAxisAlignment.center,
            children: [
              const Icon(Icons.music_note, size: 56, color: SpotterfyTheme.muted),
              const SizedBox(height: 12),
              Text(
                _controller.text.trim().isEmpty
                    ? 'Start typing to search songs on YouTube'
                    : 'Keep typing to search YouTube',
                style: const TextStyle(
                  color: SpotterfyTheme.text,
                  fontWeight: FontWeight.w600,
                  fontSize: 15,
                ),
                textAlign: TextAlign.center,
              ),
            ],
          ),
        ),
      );
    }

    final player = context.watch<PlayerProvider>();
    return ListView.builder(
      padding: const EdgeInsets.only(bottom: 100),
      itemCount: _results.length,
      itemBuilder: (_, i) {
        final track = _results[i];
        final isSelected = player.currentTrack?.id == track.id;
        return TrackTile(
          track: track,
          isSelected: isSelected,
          onPlay: () {
            if (isSelected) {
              context.read<PlayerProvider>().togglePlayPause();
            } else {
              context.read<PlayerProvider>().play(track, queue: _results);
            }
          },
        );
      },
    );
  }
}
